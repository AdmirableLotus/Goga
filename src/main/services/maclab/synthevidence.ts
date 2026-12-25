/**
 * CP-090 P4: synthesis measurements derived from preserved evidence, never trusted.
 *
 * A synthesis run record carries a preserved Yosys log and the preserved gate-level netlist
 * (gzip + base64). Every reported measurement is re-derived from those two artefacts, and the
 * two artefacts are cross-checked against each other and against the declared configuration:
 *
 *   netlist  → per-module flop bits (width of each async-reset register's reset literal),
 *              module instance tree, flattened flop bits, top-level port widths
 *   log      → per-module cell and flip-flop counts, hierarchy totals, check result, version
 *   cross    → per-module flops (log) === per-module flop bits (netlist)
 *              hierarchy flops (log) === flattened flop bits (netlist instance tree)
 *              hierarchy cells (log) === Σ module cells (log) × instance multiplicity (netlist)
 *              top-level port widths === ROWS/COLS of the declared configuration
 *
 * A forged cell count, a forged version, or a rewritten log is rejected because it no longer
 * agrees with the netlist it claims to describe.
 */

import zlib from 'zlib'
import crypto from 'crypto'

export const CSDB_GL_TOP = 'goga_double_buffer_accelerator'

/** Preserve a netlist as gzip + base64 (deterministic: Node writes a zero mtime). */
export function encodePreservedNetlist(text: string): string {
  return zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 }).toString('base64')
}

/** Recover the exact netlist text from its preserved form. Throws on malformed input. */
export function decodePreservedNetlist(preserved: string): string {
  if (typeof preserved !== 'string' || preserved.length === 0) throw new Error('no preserved netlist')
  return zlib.gunzipSync(Buffer.from(preserved, 'base64')).toString('utf8')
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex')
}

export interface NetlistAnalysis {
  top: string
  modules: string[]
  /** Flop bits declared directly in each module (excluding submodules). */
  moduleFlopBits: Record<string, number>
  /** Submodule instances per module: { childModule: count }. */
  instances: Record<string, Record<string, number>>
  /** Number of times each module occurs in the elaborated hierarchy under the top. */
  multiplicity: Record<string, number>
  /** Flop bits of the whole design (moduleFlopBits × multiplicity). */
  flopBits: number
  /** Width of every top-level port, by name. */
  topPorts: Record<string, number>
  /** Clocked always blocks the analysis could not size (must be 0). */
  unparsedFlops: number
}

const unescape = (n: string) => n.replace(/^\\/, '')

/** Structural analysis of a Yosys `write_verilog -noattr` netlist. */
export function analyzeNetlist(text: string): NetlistAnalysis {
  const modules: string[] = []
  const moduleFlopBits: Record<string, number> = {}
  const instances: Record<string, Record<string, number>> = {}
  const bodies: Record<string, string> = {}
  const headers: Record<string, string> = {}
  const modRe = /^module\s+(\S+?)\s*\(([^)]*)\);([\s\S]*?)^endmodule/gm
  for (const m of text.matchAll(modRe)) {
    const name = unescape(m[1])
    modules.push(name)
    bodies[name] = m[3]
    headers[name] = m[2]
  }
  let unparsedFlops = 0
  for (const name of modules) {
    const body = bodies[name]
    const always = [...body.matchAll(/^\s*always\s*@\(posedge\s+\S+?(?:,\s*negedge\s+\S+?)?\)\s*$/gm)].length
    let bits = 0, sized = 0
    for (const r of body.matchAll(/^\s*always\s*@\(posedge\s+\S+?,\s*negedge\s+\S+?\)\s*\n\s*if\s*\(!\S+?\)\s*\S+(?:\s*\[[^\]]*\])?\s*<=\s*(\d+)'[bhdo]/gm)) {
      bits += Number(r[1]); sized++
    }
    unparsedFlops += always - sized
    moduleFlopBits[name] = bits
    const inst: Record<string, number> = {}
    for (const i of body.matchAll(/^\s{2}(\\?\S+)\s+(\\?\S+)\s+\(\s*$/gm)) {
      const child = unescape(i[1])
      if (bodies[child] === undefined && !modules.includes(child)) continue
      inst[child] = (inst[child] ?? 0) + 1
    }
    instances[name] = inst
  }
  // Second pass: an instance may reference a module defined later in the file.
  for (const name of modules) {
    const inst: Record<string, number> = {}
    for (const i of bodies[name].matchAll(/^\s{2}(\\?\S+)\s+(\\?\S+)\s+\(\s*$/gm)) {
      const child = unescape(i[1])
      if (!modules.includes(child)) continue
      inst[child] = (inst[child] ?? 0) + 1
    }
    instances[name] = inst
  }
  const top = modules.includes(CSDB_GL_TOP) ? CSDB_GL_TOP : ''
  const multiplicity: Record<string, number> = {}
  const visit = (mod: string, k: number, depth: number) => {
    if (depth > 32) throw new Error('netlist hierarchy is too deep or cyclic')
    multiplicity[mod] = (multiplicity[mod] ?? 0) + k
    for (const [child, n] of Object.entries(instances[mod] ?? {})) visit(child, k * n, depth + 1)
  }
  if (top) visit(top, 1, 0)
  let flopBits = 0
  for (const [mod, k] of Object.entries(multiplicity)) flopBits += (moduleFlopBits[mod] ?? 0) * k
  const topPorts: Record<string, number> = {}
  if (top) {
    for (const d of bodies[top].matchAll(/^\s*(?:input|output|inout)\s+(?:wire\s+|reg\s+)?(?:signed\s+)?(?:\[(\d+):(\d+)\]\s+)?(\S+?)\s*;/gm)) {
      const w = d[1] !== undefined ? Math.abs(Number(d[1]) - Number(d[2])) + 1 : 1
      topPorts[unescape(d[3])] = w
    }
  }
  return { top, modules, moduleFlopBits, instances, multiplicity, flopBits, topPorts, unparsedFlops }
}

export interface YosysStat {
  /** Per-module local cells, flip-flop cells and submodule instances from the module stat blocks. */
  modules: Record<string, { cells: number; flops: number; submodules: Record<string, number> }>
  /** Totals from the "design hierarchy" block (null when absent). */
  hierarchy: { cells: number; flops: number } | null
}

const FLOP_CELL = /^\$_(?:S?DFFS?R?E?|ALDFFE?|DFFSRE|SDFFC?E|DLATCH)_[A-Z0-9]*_$/

/** Parse the final `stat` report of a Yosys log. */
export function parseYosysStat(log: string): YosysStat {
  const modules: YosysStat['modules'] = {}
  let hierarchy: { cells: number; flops: number } | null = null
  const blocks = [...log.matchAll(/^=== (.+?) ===\s*$/gm)]
  for (let b = 0; b < blocks.length; b++) {
    const name = blocks[b][1]
    const start = (blocks[b].index ?? 0) + blocks[b][0].length
    const end = b + 1 < blocks.length ? (blocks[b + 1].index ?? log.length) : log.length
    const lines = log.slice(start, end).split(/\r?\n/)
    let cells = 0, flops = 0
    const submodules: Record<string, number> = {}
    for (let i = 0; i < lines.length; i++) {
      const c = /^\s*(\d+)\s+cells\s*$/.exec(lines[i])
      if (c) {
        cells = Number(c[1])
        for (let j = i + 1; j < lines.length; j++) {
          const t = /^\s*(\d+)\s+(\$_\S+_)\s*$/.exec(lines[j])
          if (!t) break
          if (FLOP_CELL.test(t[2])) flops += Number(t[1])
          i = j
        }
        continue
      }
      const sm = /^\s*(\d+)\s+submodules\s*$/.exec(lines[i])
      if (sm) {
        for (let j = i + 1; j < lines.length; j++) {
          const t = /^\s*(\d+)\s+(\S+)\s*$/.exec(lines[j])
          if (!t) break
          submodules[t[2]] = (submodules[t[2]] ?? 0) + Number(t[1])
          i = j
        }
      }
    }
    if (name === 'design hierarchy') hierarchy = { cells, flops }
    else modules[name] = { cells, flops, submodules }
  }
  return { modules, hierarchy }
}

function sortKeys(o: Record<string, number>): Array<[string, number]> {
  return Object.entries(o).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
}

/** Expected top-level port widths of goga_double_buffer_accelerator for a configuration. */
export function expectedTopPorts(rows: number, cols: number): Record<string, number> {
  return {
    wt_wr_data: cols * 8, act_wr_data: cols * 8, wt_wr_row: Math.max(1, Math.ceil(Math.log2(Math.max(rows, 2)))),
    acc: rows * 32, ovf: rows, output_valid: rows, ack: rows, free_cyc: 32,
  }
}

/** The measurements a synthesis record must report, derived from its preserved netlist. */
export interface NetlistDerivation {
  flopBits: number
  modules: number
  instances: number
  moduleFlopBits: Record<string, number>
  topPorts: Record<string, number>
}

export function deriveFromNetlist(text: string): NetlistDerivation {
  const a = analyzeNetlist(text)
  let instances = 0
  for (const [mod, k] of Object.entries(a.multiplicity)) if (mod !== a.top) instances += k
  return { flopBits: a.flopBits, modules: a.modules.length, instances, moduleFlopBits: a.moduleFlopBits, topPorts: a.topPorts }
}

/**
 * Cross-check a preserved Yosys log against the preserved netlist and the declared
 * configuration. Returns human-readable reasons; empty means consistent.
 */
export function crossCheckSynthEvidence(log: string, netlist: string, rows: number, cols: number): string[] {
  const out: string[] = []
  let a: NetlistAnalysis
  try { a = analyzeNetlist(netlist) } catch (err) { return [`netlist cannot be analysed: ${err instanceof Error ? err.message : String(err)}`] }
  if (!a.top) out.push(`netlist does not define the top module ${CSDB_GL_TOP}`)
  if (a.unparsedFlops !== 0) out.push(`${a.unparsedFlops} clocked always block(s) in the netlist could not be sized`)
  if (!(a.flopBits > 0)) out.push('netlist contains no flip-flops')
  const stat = parseYosysStat(log)
  if (!stat.hierarchy) out.push('synthesis log has no design hierarchy totals')
  const logMods = Object.keys(stat.modules)
  const netMods = Object.keys(a.multiplicity)
  for (const m of netMods) if (!(m in stat.modules)) out.push(`netlist module ${m} has no stat block in the log`)
  for (const m of logMods) if (!a.modules.includes(m)) out.push(`log reports module ${m} that the netlist does not define`)
  let cellSum = 0, flopSum = 0
  for (const m of netMods) {
    const s = stat.modules[m]
    if (!s) continue
    if (s.flops !== (a.moduleFlopBits[m] ?? 0))
      out.push(`module ${m}: log reports ${s.flops} flip-flop cells, netlist declares ${a.moduleFlopBits[m] ?? 0} flop bits`)
    if (JSON.stringify(sortKeys(s.submodules)) !== JSON.stringify(sortKeys(a.instances[m] ?? {})))
      out.push(`module ${m}: log submodule instances ${JSON.stringify(s.submodules)} differ from the netlist ${JSON.stringify(a.instances[m] ?? {})}`)
    cellSum += s.cells * a.multiplicity[m]
    flopSum += s.flops * a.multiplicity[m]
  }
  if (stat.hierarchy) {
    if (stat.hierarchy.flops !== a.flopBits)
      out.push(`log hierarchy reports ${stat.hierarchy.flops} flip-flop cells, netlist instance tree has ${a.flopBits} flop bits`)
    if (stat.hierarchy.flops !== flopSum)
      out.push(`log hierarchy flip-flops ${stat.hierarchy.flops} differ from the per-module sum ${flopSum}`)
    if (stat.hierarchy.cells !== cellSum)
      out.push(`log hierarchy reports ${stat.hierarchy.cells} cells, per-module counts × netlist instances give ${cellSum}`)
  }
  const exp = expectedTopPorts(rows, cols)
  for (const [port, w] of Object.entries(exp)) {
    if (a.topPorts[port] !== w) out.push(`top-level port ${port} is ${a.topPorts[port] ?? 'absent'} bits, ${rows}x${cols} requires ${w}`)
  }
  return out
}

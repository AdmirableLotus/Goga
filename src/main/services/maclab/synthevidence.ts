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


// ── CP-091 P3: machine-readable synthesis evidence (Yosys write_json + stat -json) ──────────
//
// The JSON netlist is analysed independently of the Verilog netlist and of the text log:
//   cells     per-module cell counts by type, hierarchical totals through the instance tree
//   ports     direction and width of every top-level port
//   wiring    every cell input / module output bit is driven exactly once (port input, cell
//             output or constant); undefined constants are counted
//   library   every leaf cell is a Yosys generic gate or flop; anything else (a coarse $add,
//             an unmapped $mul, an unknown module) is rejected
// and cross-checked against stat -json, the text stat log and the Verilog netlist.

const GATE_CELL = /^\$_(?:BUF|NOT|AND|OR|XOR|XNOR|NAND|NOR|ANDNOT|ORNOT|MUX|NMUX|AOI3|OAI3|AOI4|OAI4)_$/

export interface PortSpec { direction: 'input' | 'output' | 'inout'; width: number }

export interface JsonNetlistDerivation {
  top: string
  modules: number
  instances: number
  /** Σ (leaf cells of each module — submodule instances excluded) × instance multiplicity. */
  totalCells: number
  /** Generic flop cells × multiplicity (one cell = one bit after techmap). */
  flopBits: number
  /** Leaf cell types over the whole hierarchy (× multiplicity), sorted by type. */
  cellsByType: Record<string, number>
  topPorts: Record<string, PortSpec>
  /** Consumed bits (cell inputs, module outputs) that nothing drives. */
  undrivenBits: number
  /** Bits with more than one driver. */
  multiplyDrivenBits: number
  /** Constant x/z bits feeding cell inputs (don't-care values left by synthesis). */
  undefinedConstantBits: number
  /** Cells whose type is neither a generic gate/flop nor a module of the design. */
  unknownCellTypes: string[]
  /** Cells without port directions (their connectivity cannot be checked). */
  cellsWithoutDirections: number
}

export interface YosysStatJson {
  designCells: number
  modules: Record<string, { cells: number; byType: Record<string, number> }>
}

type JsonBit = number | string
interface JsonCell { type: string; port_directions?: Record<string, string>; connections: Record<string, JsonBit[]> }
interface JsonModule { ports: Record<string, { direction: string; bits: JsonBit[] }>; cells: Record<string, JsonCell> }

function sortedRecord(o: Record<string, number>): Record<string, number> {
  return Object.fromEntries(sortKeys(o))
}

/** Analyse a Yosys `write_json` netlist. Throws on malformed JSON. */
export function analyzeJsonNetlist(text: string, top: string = CSDB_GL_TOP): JsonNetlistDerivation {
  const j = JSON.parse(text) as { modules?: Record<string, JsonModule> }
  if (!j || typeof j !== 'object' || !j.modules || typeof j.modules !== 'object') throw new Error('JSON netlist has no modules')
  const mods = j.modules
  if (!mods[top]) throw new Error(`JSON netlist does not define the top module ${top}`)
  const multiplicity: Record<string, number> = {}
  const visit = (m: string, k: number, depth: number) => {
    if (depth > 32) throw new Error('JSON netlist hierarchy is cyclic or too deep')
    multiplicity[m] = (multiplicity[m] ?? 0) + k
    for (const c of Object.values(mods[m].cells ?? {})) if (mods[c.type]) visit(c.type, k, depth + 1)
  }
  visit(top, 1, 0)
  let totalCells = 0, flopBits = 0, instances = 0, undriven = 0, multi = 0, undef = 0, noDir = 0
  const byType: Record<string, number> = {}
  const unknown = new Set<string>()
  for (const [name, m] of Object.entries(mods)) {
    const k = multiplicity[name] ?? 0
    const cells = Object.values(m.cells ?? {})
    totalCells += cells.filter(c => !mods[c.type]).length * k
    const drivers = new Map<number, number>()
    const drive = (b: JsonBit) => { if (typeof b === 'number') drivers.set(b, (drivers.get(b) ?? 0) + 1) }
    const consumed: JsonBit[] = []
    for (const p of Object.values(m.ports ?? {})) {
      if (p.direction === 'input' || p.direction === 'inout') p.bits.forEach(drive)
      if (p.direction === 'output' || p.direction === 'inout') consumed.push(...p.bits)
    }
    for (const c of cells) {
      if (mods[c.type]) { if (name !== top || k > 0) instances += k }
      else if (FLOP_CELL.test(c.type)) { flopBits += k; byType[c.type] = (byType[c.type] ?? 0) + k }
      else if (GATE_CELL.test(c.type)) byType[c.type] = (byType[c.type] ?? 0) + k
      else unknown.add(c.type)
      const dirs = c.port_directions
      if (!dirs) { noDir++; continue }
      for (const [port, bits] of Object.entries(c.connections ?? {})) {
        const d = dirs[port]
        if (d === 'output') bits.forEach(drive)
        else if (d === 'input') consumed.push(...bits)
        else noDir++
      }
    }
    for (const b of consumed) {
      if (typeof b === 'number') { if (!drivers.has(b)) undriven++ }
      else if (b !== '0' && b !== '1') undef++
    }
    for (const n of drivers.values()) if (n > 1) multi++
  }
  const topPorts: Record<string, PortSpec> = {}
  for (const [pn, p] of Object.entries(mods[top].ports ?? {}))
    topPorts[pn] = { direction: p.direction as PortSpec['direction'], width: p.bits.length }
  return {
    top, modules: Object.keys(multiplicity).length, instances, totalCells, flopBits,
    cellsByType: sortedRecord(byType), topPorts, undrivenBits: undriven, multiplyDrivenBits: multi,
    undefinedConstantBits: undef, unknownCellTypes: [...unknown].sort(), cellsWithoutDirections: noDir,
  }
}

/** Parse Yosys `stat -json` output. Throws on malformed JSON. */
export function parseYosysStatJson(text: string): YosysStatJson {
  const j = JSON.parse(text) as { design?: { num_cells?: number }; modules?: Record<string, { num_cells?: number; num_cells_by_type?: Record<string, number> }> }
  if (!j || !j.design || typeof j.design.num_cells !== 'number' || !j.modules) throw new Error('stat JSON has no design totals')
  const modules: YosysStatJson['modules'] = {}
  for (const [n, m] of Object.entries(j.modules)) modules[unescape(n)] = { cells: Number(m.num_cells), byType: sortedRecord(m.num_cells_by_type ?? {}) }
  return { designCells: j.design.num_cells, modules }
}

/** Expected direction and width of every top-level port for a configuration. */
export function expectedTopPortSpec(rows: number, cols: number): Record<string, PortSpec> {
  const rowBits = Math.max(1, Math.ceil(Math.log2(Math.max(rows, 2))))
  const i = (width: number): PortSpec => ({ direction: 'input', width })
  const o = (width: number): PortSpec => ({ direction: 'output', width })
  return {
    clk: i(1), rst_n: i(1), wt_wr_en: i(1), wt_wr_row: i(rowBits), wt_wr_data: i(cols * 8), act_wr_en: i(1),
    act_wr_data: i(cols * 8), start: i(1), load_ready: o(1), active_busy: o(1), active_done: o(1), acc_retain: i(1),
    acc: o(rows * 32), ovf: o(rows), output_valid: o(rows), ack: i(rows), active_bank: o(1), switch_ok: o(1), free_cyc: o(32),
  }
}

/**
 * Cross-check the machine-readable netlist against stat -json, the text log, the Verilog
 * netlist and the declared configuration. Returns reasons; empty means consistent.
 */
export function crossCheckJsonSynthEvidence(
  jsonNetlist: string, statJson: string, log: string, verilog: string, rows: number, cols: number,
): string[] {
  const out: string[] = []
  let d: JsonNetlistDerivation, st: YosysStatJson
  try { d = analyzeJsonNetlist(jsonNetlist) } catch (err) { return [`JSON netlist cannot be analysed: ${err instanceof Error ? err.message : String(err)}`] }
  try { st = parseYosysStatJson(statJson) } catch (err) { return [`stat JSON cannot be parsed: ${err instanceof Error ? err.message : String(err)}`] }
  const exp = expectedTopPortSpec(rows, cols)
  for (const [pn, spec] of Object.entries(exp)) {
    const got = d.topPorts[pn]
    if (!got) out.push(`top-level port ${pn} is absent from the JSON netlist`)
    else if (got.direction !== spec.direction || got.width !== spec.width)
      out.push(`top-level port ${pn} is ${got.direction} ${got.width}, ${rows}x${cols} requires ${spec.direction} ${spec.width}`)
  }
  for (const pn of Object.keys(d.topPorts)) if (!(pn in exp)) out.push(`unexpected top-level port ${pn}`)
  if (d.undrivenBits !== 0) out.push(`${d.undrivenBits} consumed bit(s) have no driver`)
  if (d.multiplyDrivenBits !== 0) out.push(`${d.multiplyDrivenBits} bit(s) have more than one driver`)
  if (d.unknownCellTypes.length > 0) out.push(`cells outside the generic gate/flop library: ${d.unknownCellTypes.join(', ')}`)
  if (d.cellsWithoutDirections !== 0) out.push(`${d.cellsWithoutDirections} cell connection(s) have no port direction`)
  if (!(d.flopBits > 0)) out.push('JSON netlist contains no flip-flops')
  if (d.totalCells !== st.designCells) out.push(`JSON netlist has ${d.totalCells} cells, stat -json reports ${st.designCells}`)
  const j = JSON.parse(jsonNetlist) as { modules: Record<string, JsonModule> }
  for (const [n, m] of Object.entries(j.modules)) {
    const sm = st.modules[n]
    if (!sm) { out.push(`stat -json has no entry for module ${n}`); continue }
    const counts: Record<string, number> = {}
    for (const c of Object.values(m.cells ?? {})) counts[c.type] = (counts[c.type] ?? 0) + 1
    const leaf = Object.values(m.cells ?? {}).filter(c => !j.modules[c.type]).length
    if (sm.cells !== leaf) out.push(`module ${n}: stat -json reports ${sm.cells} cells, JSON netlist has ${leaf} leaf cells`)
    if (JSON.stringify(sortedRecord(counts)) !== JSON.stringify(sm.byType)) out.push(`module ${n}: cell types differ between the JSON netlist and stat -json`)
  }
  for (const n of Object.keys(st.modules)) if (!j.modules[n]) out.push(`stat -json reports module ${n} that the JSON netlist does not define`)
  const textStat = parseYosysStat(log)
  if (textStat.hierarchy && textStat.hierarchy.cells !== d.totalCells) out.push(`text log reports ${textStat.hierarchy.cells} cells, JSON netlist has ${d.totalCells}`)
  if (textStat.hierarchy && textStat.hierarchy.flops !== d.flopBits) out.push(`text log reports ${textStat.hierarchy.flops} flip-flops, JSON netlist has ${d.flopBits}`)
  try {
    const v = analyzeNetlist(verilog)
    if (v.flopBits !== d.flopBits) out.push(`Verilog netlist has ${v.flopBits} flop bits, JSON netlist has ${d.flopBits}`)
    for (const [pn, w] of Object.entries(v.topPorts)) if (d.topPorts[pn]?.width !== w) out.push(`port ${pn}: Verilog netlist width ${w} differs from the JSON netlist`)
  } catch (err) { out.push(`Verilog netlist cannot be analysed: ${err instanceof Error ? err.message : String(err)}`) }
  return out
}

/**
 * Design source files Yosys actually read, from its log (Verilog frontend invocations).
 * Yosys's own cell library (share/yosys/*.v, read by techmap) is not a design dependency.
 */
export function yosysFilesRead(log: string): string[] {
  const reads = [...String(log ?? '').matchAll(/Executing Verilog(?:-2005)? frontend: ([^\r\n]+)/g)].map(m => m[1].trim())
  return [...new Set(reads.filter(f => !/[\\/]share[\\/]yosys[\\/]/i.test(f)).map(f => f.replace(/^.*[\\/]/, '')))].sort()
}

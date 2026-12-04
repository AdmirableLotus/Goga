import fs from 'fs'
import path from 'path'
import { writeAtomic } from '../risk/state'

/**
 * The practice-trading journal, with its integrity handled explicitly.
 *
 * The defect this fixes: the journal was read with `try { JSON.parse(...) } catch { return [] }`.
 * A corrupt file therefore read as an EMPTY journal, and the next trade was written over it —
 * every earlier record destroyed by a single unreadable byte. There were two more holes: nothing
 * checked that a read had actually succeeded, and the size cap was `slice(-1000)`, which silently
 * dropped the oldest records.
 *
 * The rules here:
 *
 *   1. **A read failure is a failure, not an empty journal.** `read()` returns a result object.
 *      A corrupt or unreadable file is `ok: false` with a named cause, and `append()` refuses
 *      while that is so: nothing is written over a file Goga could not read.
 *   2. **A corrupt file is reported, never discarded.** It is left exactly where it is, and the
 *      message says what is wrong and what to do. Goga does not move it aside or "repair" it by
 *      starting a new one.
 *   3. **Restarts change nothing.** The journal is a plain file; the tests read it back through a
 *      fresh instance and compare, which is what a restart does.
 *   4. **A size cap never drops an original.** When the active file reaches `maxEntries`, the
 *      oldest chunk is moved — whole, unchanged — into a dated archive file beside it, and the
 *      active file keeps the newest. Nothing is deleted, and every original is still readable.
 */

export interface TradingJournalEntry {
  time: string
  symbol: string
  side: string
  qty: number
  price: number
  stop?: number
  target?: number
  reason: string
  orderId?: string
  status: string
}

export interface JournalReadOk { ok: true; entries: TradingJournalEntry[] }
export interface JournalReadFail { ok: false; code: 'corrupt' | 'unreadable'; problem: string }
export type JournalRead = JournalReadOk | JournalReadFail

/** Keep at most this many entries in the active file before archiving the oldest chunk. */
export const JOURNAL_MAX_ENTRIES = 1000
/** How many of the oldest entries move into an archive when the cap is reached. */
export const JOURNAL_ARCHIVE_CHUNK = 500

/**
 * A record's identity, for deduplication across the active file and its archives.
 *
 * Deliberately built from the fields that make a trade record what it is. Two records that agree on
 * all of them are the same trade written twice — which is exactly what a retention pass re-run after
 * a restart would produce if it were not checked.
 */
export function archiveKey(e: TradingJournalEntry): string {
  return [e.time, e.symbol, e.side, e.qty, e.price, e.reason, e.status, e.orderId ?? ''].join('|')
}

export class TradingJournal {
  constructor(private file: string) {}

  /** Every entry, oldest first. Fails closed with a named cause. */
  read(): JournalRead {
    return this.readFile(this.file)
  }

  /** One file read, with the same fail-closed rules. Used for the active file and every archive. */
  private readFile(file: string, optional = false): JournalRead {
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        // The active file missing on a genuine first run is an empty journal; an archive that
        // vanished between listing it and reading it is not the journal's problem either.
        if (optional || file === this.file) return { ok: true, entries: [] }
        return { ok: true, entries: [] }
      }
      return { ok: false, code: 'unreadable', problem: `the trading journal could not be read (${code ?? 'unknown error'})` }
    }
    if (!text.trim()) return { ok: true, entries: [] }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        ok: false, code: 'corrupt',
        problem: file === this.file
          ? 'the trading journal is not valid JSON (it was probably cut short while being written), so Goga will not add to it or read past it'
          : `the trading journal archive ${path.basename(file)} is not valid JSON, so the records in it cannot be read`,
      }
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, code: 'corrupt', problem: 'the trading journal is not a list of trades, so Goga will not add to it' }
    }
    const entries: TradingJournalEntry[] = []
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue
      const e = raw as Partial<TradingJournalEntry>
      if (typeof e.symbol !== 'string' || typeof e.time !== 'string') continue
      entries.push(e as TradingJournalEntry)
    }
    return { ok: true, entries }
  }

  /**
   * Every record: the active file plus every archive, oldest first, with each record appearing
   * exactly once.
   *
   * The defect this fixes: `read()` saw only the active file, so as soon as retention moved the
   * oldest records into an archive they disappeared from every read, lookup and search — the
   * records were preserved on disk and invisible to the product. Deduplication is by record
   * identity (time + symbol + side + qty + price + reason), so a retention pass that ran twice, or
   * a restart in the middle of one, cannot make a record appear twice.
   */
  all(): JournalRead {
    const active = this.read()
    if (!active.ok) return active
    const seen = new Set<string>()
    const out: TradingJournalEntry[] = []
    const add = (e: TradingJournalEntry) => {
      const k = archiveKey(e)
      if (seen.has(k)) return
      seen.add(k)
      out.push(e)
    }
    // Archives first: they hold the OLDEST records, and this keeps the merged list oldest-first.
    for (const a of this.archives()) {
      const r = this.readFile(a, true)
      if (!r.ok) return r // a corrupt archive is reported, not silently skipped
      for (const e of r.entries) add(e)
    }
    for (const e of active.entries) add(e)
    return { ok: true, entries: out }
  }

  /**
   * Every record matching a text query, across the active file and every archive.
   *
   * The query is matched case-insensitively against the fields a person would search by: symbol,
   * side, reason, status, order id and the date. An empty query returns every record.
   */
  search(query: string): TradingJournalEntry[] {
    const q = String(query ?? '').trim().toLowerCase()
    const r = this.all()
    if (!r.ok) return []
    if (!q) return r.entries
    return r.entries.filter(e => {
      const hay = [e.symbol, e.side, e.reason, e.status, e.orderId ?? '', e.time, String(e.qty), String(e.price)]
        .join(' ').toLowerCase()
      return hay.includes(q)
    })
  }

  /** The newest `limit` entries, including any that retention has archived. */
  recent(limit = 20): TradingJournalEntry[] {
    const r = this.all()
    return r.ok ? r.entries.slice(-limit) : []
  }

  /**
   * Append an entry. Refuses — with the cause — when the current journal cannot be read, so a
   * corrupt file is never overwritten. Archives rather than truncating when the cap is reached.
   *
   * A record that already exists anywhere in the journal — active file or any archive — is not
   * written again, so a retention pass repeated after a restart cannot duplicate it.
   */
  append(entry: TradingJournalEntry): { ok: true; archived: string | null } | { ok: false; problem: string } {
    // The active file first: a corrupt active file is a refusal, unchanged from before.
    const r = this.read()
    if (!r.ok) return { ok: false, problem: `${r.problem}. Nothing was written, so no earlier record was destroyed.` }
    // Then the whole set, so a record that lives in an archive is not added a second time.
    const merged = this.all()
    if (!merged.ok) return { ok: false, problem: `${merged.problem}. Nothing was written, so no earlier record was destroyed.` }
    if (merged.entries.some(e => archiveKey(e) === archiveKey(entry))) {
      return { ok: true, archived: null }
    }
    const all = [...r.entries, entry]
    let active = all
    let archived: string | null = null
    if (all.length > JOURNAL_MAX_ENTRIES) {
      const splitAt = all.length - (JOURNAL_MAX_ENTRIES - JOURNAL_ARCHIVE_CHUNK)
      const moving = all.slice(0, splitAt)
      active = all.slice(splitAt)
      archived = this.archive(moving)
    }
    writeAtomic(this.file, `${JSON.stringify(active, null, 2)}\n`)
    return { ok: true, archived }
  }

  /** Move originals, whole and unedited, into a dated sidecar. Returns the archive path. */
  private archive(entries: TradingJournalEntry[]): string {
    const dir = path.dirname(this.file)
    const base = path.basename(this.file).replace(/\.json$/i, '')
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = path.join(dir, `${base}.archive-${stamp}.json`)
    // An archive never overwrites another archive: if the name is taken, add a suffix.
    let candidate = target
    let n = 1
    while (fs.existsSync(candidate)) candidate = target.replace(/\.json$/, `-${n++}.json`)
    writeAtomic(candidate, `${JSON.stringify(entries, null, 2)}\n`)
    return candidate
  }

  /** Every archive file beside the journal, oldest first. For a report or a test. */
  archives(): string[] {
    const dir = path.dirname(this.file)
    const base = path.basename(this.file).replace(/\.json$/i, '')
    try {
      return fs.readdirSync(dir)
        .filter(f => f.startsWith(`${base}.archive-`) && f.endsWith('.json'))
        .sort()
        .map(f => path.join(dir, f))
    } catch { return [] }
  }
}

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

export class TradingJournal {
  constructor(private file: string) {}

  /** Every entry, oldest first. Fails closed with a named cause. */
  read(): JournalRead {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { ok: true, entries: [] } // a genuine first run
      return { ok: false, code: 'unreadable', problem: `the trading journal could not be read (${code ?? 'unknown error'})` }
    }
    if (!text.trim()) return { ok: true, entries: [] }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        ok: false, code: 'corrupt',
        problem: 'the trading journal is not valid JSON (it was probably cut short while being written), so Goga will not add to it or read past it',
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

  /** The newest `limit` entries. An unreadable journal yields nothing rather than a fake empty list. */
  recent(limit = 20): TradingJournalEntry[] {
    const r = this.read()
    return r.ok ? r.entries.slice(-limit) : []
  }

  /**
   * Append an entry. Refuses — with the cause — when the current journal cannot be read, so a
   * corrupt file is never overwritten. Archives rather than truncating when the cap is reached.
   */
  append(entry: TradingJournalEntry): { ok: true; archived: string | null } | { ok: false; problem: string } {
    const r = this.read()
    if (!r.ok) return { ok: false, problem: `${r.problem}. Nothing was written, so no earlier record was destroyed.` }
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

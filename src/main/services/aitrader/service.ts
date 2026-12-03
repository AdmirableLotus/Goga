import type { VerifiedNote } from '../webLearning'
import { SignalJournalStore, journalSignals, noteForSignal, postToJournalSignal, readFeed, type FeedRead, type PlatformPost, type JournalEntryRead } from './platform'
import { summarise, describeEntry, type JournalSignal } from './signalLedger'

/**
 * The AI-Trader learning loop, read-only end to end.
 *
 * One pass does three things and stops:
 *   1. reads the public feed (no credential, no sign-in),
 *   2. writes each directional call into the comparison journal,
 *   3. writes each call into the web-note store as an `unverified` note.
 *
 * It never prepares, approves or sends an order, and it never publishes. There is no method here
 * that reaches a broker: the journal is data, and the only door that acts (`web.notes.verified`)
 * refuses these notes because they are unverified.
 */

/**
 * The minimum of the web-note store this module needs. The real store is WebLearnService, whose
 * `remember()` applies the kill switch and the hourly cap before writing anything.
 */
export interface NoteSink {
  remember: (draft: Omit<VerifiedNote, 'id'>) => { note: VerifiedNote | null; blocked?: string }
}

export interface AiTraderDeps {
  http: typeof fetch
  /** Where the journal file lives; '' keeps it in memory only. */
  journalFile: string
  now?: () => Date
  /** The live web-note store, read fresh on each call. */
  notes?: () => NoteSink | null
}

export interface RecordOutcome {
  read: FeedRead
  /** Posts that made a directional call and were journaled. */
  recorded: JournalSignal[]
  /** Posts that carried no direction or no symbol, so there is nothing to measure. */
  skipped: number
  /** Set when the note store refused the write (kill switch off or the hourly cap reached). */
  noteBlocked: string | null
  /** Set when the journal itself could not be read, so nothing was recorded. */
  journalProblem?: string | null
}

/** Journal + note one platform post, if it makes a directional call. */
export function recordPost(
  store: SignalJournalStore, post: PlatformPost, noteStore: NoteSink | null, nowISO = new Date().toISOString(),
): { signal: JournalSignal | null; noteBlocked: string | null } {
  const signal = postToJournalSignal(post, nowISO)
  if (!signal) return { signal: null, noteBlocked: null }
  const { entry } = store.put(signal)
  if (!noteStore) return { signal: entry, noteBlocked: 'the web-note store is not running' }
  const saved = noteStore.remember(noteForSignal(entry))
  return { signal: entry, noteBlocked: saved.blocked ?? null }
}

/** Read the feed once and record everything directional. Never throws. */
export async function readAndRecord(deps: AiTraderDeps, limit = 20): Promise<RecordOutcome & { journalProblem: string | null }> {
  const notes = deps.notes?.() ?? null
  // If the journal cannot be read, nothing is recorded: writing would replace it with a partial
  // file and destroy every earlier record. The failure is reported instead.
  const store = new SignalJournalStore(deps.journalFile)
  const probe = store.readResult()
  if (!probe.ok) {
    const read = await readFeed({ http: deps.http, now: deps.now }, limit)
    return { read, recorded: [], skipped: read.posts.length, noteBlocked: null, journalProblem: probe.problem }
  }
  const read = await readFeed({ http: deps.http, now: deps.now }, limit)
  const recorded: JournalSignal[] = []
  let skipped = 0
  let noteBlocked: string | null = null
  for (const post of read.posts) {
    const r = recordPost(store, post, notes, read.fetchedAt)
    if (r.signal) recorded.push(r.signal)
    else skipped++
    if (r.noteBlocked) noteBlocked = r.noteBlocked
  }
  return { read, recorded, skipped, noteBlocked, journalProblem: null }
}

/** The journal, newest first, as plain text. Says "not enough records to tell" when it must. */
export function journalReport(deps: AiTraderDeps, limit = 12): string {
  const store = new SignalJournalStore(deps.journalFile)
  const probe = store.readResult()
  if (!probe.ok) {
    return `The AI-Trader journal could not be read: ${probe.problem}. It has not been changed, and nothing new will be written until it is looked at.`
  }
  const all = journalSignals(store)
  const sum = summarise(all)
  if (!all.length) return 'The AI-Trader journal is empty. Say "read the ai-trader feed" and I will read the public signals and start a record.'
  const newest = store.entries()
    .sort((a, b) => Date.parse(b.original.readAt) - Date.parse(a.original.readAt))
    .slice(0, limit)
  const head = `${sum.signals} platform signal(s) on record, ${sum.resolved} settled, ${sum.pending} still waiting on a later price.`
  return `${head}\n\n${sum.conclusion}\n\n${newest.map((e, i) => describeEntryWithHistory(e, i + 1)).join('\n\n')}`
}

/** One entry with its revisions laid out, so a reader sees the original and what came after. */
export function describeEntryWithHistory(e: JournalEntryRead, index: number): string {
  const lines = [describeEntry(e.original, index)]
  const measurements = e.revisions.filter(r => r.kind === 'measurement')
  const others = e.revisions.filter(r => r.kind !== 'measurement')
  for (const r of others) {
    lines.push(`   revision (${r.kind}, ${r.recordedAt.slice(0, 16).replace('T', ' ')}) — ${r.note}`)
  }
  if (measurements.length > 1) {
    lines.push(`   ${measurements.length} measurements on record; the newest is shown above and all are kept:`)
    for (const m of measurements) lines.push(`     ${m.recordedAt.slice(0, 16).replace('T', ' ')} — ${m.note}`)
  }
  return lines.join('\n')
}

/**
 * Record one of Goga's OWN strategy signals in the journal, so the record shows what he did and
 * when — and states, in the entry itself, that publishing it is blocked on a credential. This does
 * not publish anything and does not place anything: the strategies keep trading Alpaca paper exactly
 * as they did, and this is a note about that.
 */
export function recordLocalSignal(deps: AiTraderDeps, input: {
  symbol: string; side: 'long' | 'short'; strategy: string; claim: string; at?: string
}): JournalSignal {
  const at = input.at ?? (deps.now?.() ?? new Date()).toISOString()
  const store = new SignalJournalStore(deps.journalFile)
  const signal: JournalSignal = {
    id: `local-${input.strategy}-${input.symbol.replace(/[^A-Za-z0-9]/g, '')}-${Date.parse(at)}`,
    platform: 'ai-trader',
    origin: 'local',
    platformSignalId: '',
    agentName: 'Goga (own strategy)',
    agentId: null,
    symbol: input.symbol,
    side: input.side,
    claim: input.claim,
    publishedAt: at,
    readAt: at,
    sourceUrl: '',
    entryPrice: null,
    outcome: null,
    publishState: 'blocked-needs-credential',
  }
  return store.put(signal).entry
}

let instance: AiTraderDeps | null = null
export function initAiTrader(deps: AiTraderDeps): void { instance = deps }
export function aiTrader(): AiTraderDeps | null { return instance }

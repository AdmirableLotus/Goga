import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

/**
 * The persisted risk state, written atomically and read fail-closed.
 *
 * Two failure modes this exists to prevent:
 *
 *   1. A half-written file that later reads as a valid, permissive state. Every write goes to a
 *      temp file in the same directory, is flushed, and is then renamed over the real one — a
 *      rename is atomic, so a reader sees either the old complete file or the new one. On top of
 *      that each file carries a sha256 of its own payload, so a truncated or hand-edited file is
 *      detected as corrupt instead of being trusted.
 *
 *   2. A corrupt, truncated or unreadable file being read as "nothing is wrong". Every read
 *      returns a result object. There is no code path here that hands a caller a clean default
 *      when the file could not be read; `read()` says `ok: false` with a named cause, and the
 *      callers refuse orders on that.
 *
 * The one case that is allowed to create a state is a genuine first run: no state file AND no
 * "seen" marker. Once the marker exists, a missing state file means it was deleted or lost, and
 * that fails closed like any other unreadable state. The marker is written before the first
 * state is committed, so a crash in between cannot turn a lost file into a fresh start.
 */

export const SCHEMA_VERSION = 2

export interface PersistedIntent {
  id: string
  mode: 'paper' | 'live'
  symbol: string
  side: 'buy' | 'sell'
  notional: number
  createdAt: string
  expiresAt: string
  /** An intent that was spent is kept so it can never be sent again after a restart. */
  spent: boolean
}

export interface PersistedExposure {
  symbol: string
  side: string
  value: number
}

/**
 * An order Goga has sent, or is about to send, whose commitment it must keep counting.
 *
 * The defect this fixes: the record of a just-sent order lived in memory only. A restart dropped
 * it, so after a restart the account looked as though nothing had been committed until the broker
 * happened to list the order — and a reservation for an order the broker never accepted was
 * invisible either way. These are persisted in the same atomic state file and reconciled with the
 * broker's open orders on startup.
 */
export interface OrderReservation {
  /** Stable id for the reservation itself. */
  id: string
  /** The broker's order id, once a response came back. Null while the send is in flight or unknown. */
  orderId: string | null
  mode: 'paper' | 'live'
  symbol: string
  side: 'buy' | 'sell'
  /** The dollar value committed, as computed at submission. */
  notional: number
  /**
   * The exact share quantity sent, or null for a dollar-amount order. Stored so an ambiguous
   * response can be matched against the broker's own records on symbol, side and size.
   */
  qty?: number | null
  /**
   * The client order id sent with the request. The broker echoes it, and de-duplicates on it, so it
   * is the exact handle for "was this order created?" after an ambiguous answer.
   */
  clientOrderId?: string | null
  /**
   * The intent this reservation belongs to, so a second submission of the same intent can be
   * refused by name rather than treated as a new order.
   */
  intentId?: string | null
  /** When the reservation was taken. */
  at: string
  /**
   * 'held' is the normal state. 'ambiguous' means the send's outcome is UNKNOWN — the order may
   * exist. An ambiguous reservation is never released on a guess; it is resolved by reading the
   * broker's order records (see services/risk/ambiguity.ts).
   */
  state?: 'held' | 'ambiguous'
  /** When the send became ambiguous. The settle window is measured from here. */
  ambiguousAt?: string | null
  /** The broker answer that made it ambiguous, in one sentence, for the user and the audit log. */
  ambiguousReason?: string | null
}

export interface ExposureSnapshot {
  asOf: string
  equity: number
  positions: PersistedExposure[]
  openPositionCount: number
}

export interface RiskSnapshot {
  schemaVersion: number
  createdAt: string
  updatedAt: string
  liveEnabled: boolean
  halted: boolean
  haltReason: string | null
  haltedOn: string | null
  /** The trading day on which the daily loss limit was hit. */
  lossHaltDay: string | null
  /** Realised result for one trading day, so the daily loss limit survives a restart. */
  dayLoss: { day: string; realizedPnl: number } | null
  exposure: ExposureSnapshot | null
  /** Intents still outstanding, plus spent ids kept as tombstones. */
  openIntents: PersistedIntent[]
  /** Orders sent whose commitment must still be counted, persisted so a restart keeps counting it. */
  reservations: OrderReservation[]
  lastBootAt: string | null
  bootCount: number
}

export type ReadFailureCode = 'missing' | 'unreadable' | 'corrupt' | 'unsupported'

export interface ReadOk {
  ok: true
  state: RiskSnapshot
  /** True when this read had to create the very first state (genuine first run). */
  bootstrapped: boolean
}
export interface ReadFail {
  ok: false
  code: ReadFailureCode
  /** One plain sentence naming what was wrong. Shown to the user and put in the audit log. */
  problem: string
}
export type ReadResult = ReadOk | ReadFail

/** Deterministic JSON, so the checksum does not depend on key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`
}

export function checksumOf(state: RiskSnapshot): string {
  return crypto.createHash('sha256').update(stableStringify(state)).digest('hex')
}

export function freshSnapshot(now: Date): RiskSnapshot {
  const iso = now.toISOString()
  return {
    schemaVersion: SCHEMA_VERSION,
    createdAt: iso,
    updatedAt: iso,
    liveEnabled: false,
    halted: false,
    haltReason: null,
    haltedOn: null,
    lossHaltDay: null,
    dayLoss: null,
    exposure: null,
    openIntents: [],
    reservations: [],
    lastBootAt: null,
    bootCount: 0,
  }
}

interface Envelope {
  schemaVersion: number
  checksum: string
  state: RiskSnapshot
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Validate the shape this code needs before trusting any value from disk. Anything unexpected is
 * corruption, not something to paper over with a default.
 */
export function validate(raw: unknown): { ok: true; state: RiskSnapshot } | { ok: false; problem: string } {
  if (!isObject(raw)) return { ok: false, problem: 'the file is not a JSON object' }
  if (raw.schemaVersion === undefined) {
    // A v1 file (pre-checksum) is upgraded below by the caller; it carries no checksum.
    return validateLegacy(raw)
  }
  if (typeof raw.schemaVersion !== 'number' || raw.schemaVersion > SCHEMA_VERSION) {
    return { ok: false, problem: `the file says schema ${String(raw.schemaVersion)}, which this build does not understand` }
  }
  if (typeof raw.checksum !== 'string' || !isObject(raw.state)) {
    return { ok: false, problem: 'the file has no checksum or no state payload, so it cannot be trusted' }
  }
  const state = raw.state as unknown as RiskSnapshot
  if (typeof state.halted !== 'boolean' || typeof state.liveEnabled !== 'boolean') {
    return { ok: false, problem: 'the state does not say whether trading is halted, so it cannot be trusted' }
  }
  const actual = checksumOf(state)
  if (actual !== raw.checksum) {
    return { ok: false, problem: 'the checksum does not match the contents, so the file was cut short or edited outside Goga' }
  }
  return { ok: true, state: normalise(state) }
}

/** A v1 file: the previous release's shape, no checksum. Upgraded, and every field is checked. */
function validateLegacy(raw: Record<string, unknown>): { ok: true; state: RiskSnapshot } | { ok: false; problem: string } {
  if (typeof raw.halted !== 'boolean' || typeof raw.liveEnabled !== 'boolean') {
    return { ok: false, problem: 'the file does not say whether trading is halted, so it cannot be trusted' }
  }
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
  const state: RiskSnapshot = {
    ...freshSnapshot(new Date()),
    createdAt: str(raw.updatedAt) ?? new Date().toISOString(),
    updatedAt: str(raw.updatedAt) ?? new Date().toISOString(),
    liveEnabled: raw.liveEnabled,
    halted: raw.halted,
    haltReason: str(raw.haltReason),
    haltedOn: str(raw.haltedOn),
    lossHaltDay: str(raw.lossHaltDay),
  }
  return { ok: true, state }
}

/** Coerce the arrays that may be missing from an older or hand-made file into this shape. */
function normalise(s: RiskSnapshot): RiskSnapshot {
  return {
    ...s,
    openIntents: Array.isArray(s.openIntents) ? s.openIntents.filter(isObject).map(i => ({
      id: String(i.id ?? ''), mode: i.mode === 'live' ? 'live' : 'paper',
      symbol: String(i.symbol ?? ''), side: i.side === 'sell' ? 'sell' : 'buy',
      notional: Number(i.notional) || 0, createdAt: String(i.createdAt ?? ''),
      expiresAt: String(i.expiresAt ?? ''), spent: i.spent === true,
    })) : [],
    exposure: isObject(s.exposure) ? {
      asOf: String(s.exposure.asOf ?? ''), equity: Number(s.exposure.equity) || 0,
      positions: Array.isArray(s.exposure.positions) ? s.exposure.positions.filter(isObject).map(p => ({
        symbol: String(p.symbol ?? ''), side: String(p.side ?? 'long'), value: Number(p.value) || 0,
      })) : [],
      openPositionCount: Number(s.exposure.openPositionCount) || 0,
    } : null,
    dayLoss: isObject(s.dayLoss) ? { day: String(s.dayLoss.day ?? ''), realizedPnl: Number(s.dayLoss.realizedPnl) || 0 } : null,
    reservations: Array.isArray(s.reservations) ? s.reservations.filter(isObject).map(r => ({
      id: String(r.id ?? ''), orderId: r.orderId === null || r.orderId === undefined ? null : String(r.orderId),
      mode: r.mode === 'live' ? 'live' as const : 'paper' as const,
      symbol: String(r.symbol ?? ''), side: r.side === 'sell' ? 'sell' as const : 'buy' as const,
      notional: Number(r.notional), at: String(r.at ?? ''),
      qty: r.qty === null || r.qty === undefined ? null : Number(r.qty),
      clientOrderId: r.clientOrderId === null || r.clientOrderId === undefined ? null : String(r.clientOrderId),
      intentId: r.intentId === null || r.intentId === undefined ? null : String(r.intentId),
      state: r.state === 'ambiguous' ? 'ambiguous' as const : 'held' as const,
      ambiguousAt: r.ambiguousAt === null || r.ambiguousAt === undefined ? null : String(r.ambiguousAt),
      ambiguousReason: r.ambiguousReason === null || r.ambiguousReason === undefined ? null : String(r.ambiguousReason),
    })) : [],
  }
}

export interface StoreDeps {
  /** The state file. */
  file: string
  /** The marker that says a state has existed before. */
  markerFile?: string
  now?: () => Date
}

export class RiskStateStore {
  private readonly file: string
  private readonly marker: string
  private readonly now: () => Date

  constructor(deps: StoreDeps) {
    this.file = deps.file
    this.marker = deps.markerFile ?? `${deps.file}.seen`
    this.now = deps.now ?? (() => new Date())
  }

  /** Where the state lives, for a report or a diagnostic — never a credential. */
  get path(): string { return this.file }

  /**
   * Read the state. Never throws and never invents a permissive value.
   *
   * `missing` is only a bootstrappable error when this machine has never had a state file. Once
   * the marker exists, a missing file means the state was lost, and that is a refusal.
   */
  read(): ReadResult {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        if (fs.existsSync(this.marker)) {
          return {
            ok: false, code: 'missing',
            problem: 'the risk state file has gone missing since it was first written, so Goga cannot tell what is open or halted and will not trade',
          }
        }
        return this.bootstrap()
      }
      return {
        ok: false, code: 'unreadable',
        problem: `the risk state file could not be read (${code ?? 'unknown error'}), so Goga will not trade`,
      }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        ok: false, code: 'corrupt',
        problem: 'the risk state file is not valid JSON (it was probably cut short by a crash), so Goga will not trade',
      }
    }

    const validated = validate(parsed)
    if (!validated.ok) {
      return { ok: false, code: 'corrupt', problem: `the risk state file is corrupt: ${validated.problem}. Goga will not trade until it is repaired or reset.` }
    }
    // A legacy file was upgraded in memory; persist it now so the next read is checksummed too.
    if ((parsed as { schemaVersion?: number }).schemaVersion === undefined) {
      try { this.commit(validated.state) } catch { /* the in-memory state is still valid this turn */ }
    }
    this.ensureMarker()
    return { ok: true, state: validated.state, bootstrapped: false }
  }

  /** Write the state atomically: temp file in the same directory, flush, rename over. */
  commit(state: RiskSnapshot): RiskSnapshot {
    const next: RiskSnapshot = { ...state, schemaVersion: SCHEMA_VERSION, updatedAt: this.now().toISOString() }
    const envelope: Envelope = { schemaVersion: SCHEMA_VERSION, checksum: checksumOf(next), state: next }
    writeAtomic(this.file, `${JSON.stringify(envelope, null, 2)}\n`)
    this.ensureMarker()
    return next
  }

  /** Read, change, write. Refuses when the current state cannot be read, so a change cannot
   *  silently reset it. */
  update(change: (current: RiskSnapshot, now: Date) => RiskSnapshot): { ok: true; state: RiskSnapshot } | ReadFail {
    const read = this.read()
    if (!read.ok) return read
    const next = change(read.state, this.now())
    return { ok: true, state: this.commit(next) }
  }

  private bootstrap(): ReadOk {
    const state = freshSnapshot(this.now())
    // Marker first: if the commit then fails, the next read sees "seen" and fails closed rather
    // than pretending this is a first run all over again.
    this.ensureMarker()
    const written = this.commit({ ...state, lastBootAt: this.now().toISOString(), bootCount: 1 })
    return { ok: true, state: written, bootstrapped: true }
  }

  private ensureMarker(): void {
    try {
      if (!fs.existsSync(this.marker)) {
        fs.mkdirSync(path.dirname(this.marker), { recursive: true })
        fs.writeFileSync(this.marker, `${this.now().toISOString()}\n`, { mode: 0o600 })
      }
    } catch { /* the marker is a guard against a lost file, not a write barrier */ }
  }
}

/**
 * Write a file so a reader never sees half of it: same directory, flush to disk, then rename.
 * `fs.renameSync` replaces the destination atomically on Windows and POSIX alike.
 */
export function writeAtomic(file: string, contents: string): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, `${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  const fd = fs.openSync(temp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, contents)
    try { fs.fsyncSync(fd) } catch { /* flush is best effort; the rename is what matters */ }
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(temp, file)
  } catch (err) {
    try { fs.unlinkSync(temp) } catch { /* nothing to clean up */ }
    throw err
  }
}

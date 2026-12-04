/**
 * One clock for every timestamp the risk path relies on.
 *
 * The defects this fixes:
 *
 *   1. Ages were computed as `now - Date.parse(at)`. A wall clock that jumps BACKWARDS (an NTP
 *      correction, a daylight-saving change, someone setting the machine's clock) makes that
 *      difference negative. A negative age is not greater than the staleness bound, so a snapshot
 *      taken an hour ago read as fresh and the order went out against a stale account. A fresh
 *      snapshot, read after the jump, could equally read as stale and refuse a good order.
 *
 *   2. `Date.parse` accepts ambiguous, zone-less strings ("2026-12-03 12:00:00") and interprets
 *      them in the machine's local zone. Two machines, or one machine either side of a DST change,
 *      disagree about the same stored string. Nothing here parses a string without an explicit
 *      zone again: `parseInstant` accepts only a full ISO-8601 UTC instant with milliseconds.
 *
 * The rule: every instant is produced by `captureInstant`, which records the wall-clock ISO string
 * AND a monotonic reading taken at the same moment. An age is measured on the monotonic clock
 * whenever both ends of the interval have one, so a wall-clock jump changes nothing. Where only the
 * wall clock is available (a reservation read after a restart), a negative age is a REFUSAL, not a
 * fresh reading: a timestamp from the future means the clock moved, and nothing can be concluded.
 */

/** A small tolerance for clock skew between the wall clock and the monotonic clock. */
export const CLOCK_SKEW_MS = 2_000

/**
 * How old a piece of market data may be before it is treated as stale. ~6 days clears a long holiday
 * weekend of closed daily bars while still catching data that is genuinely weeks old (a delisted or
 * halted symbol, or a data-feed outage returning an old bar).
 */
export const MARKET_DATA_MAX_AGE_MS = 6 * 86_400_000

/**
 * Whether a market-data timestamp is too old (or in the future) to size an order against. Unlike
 * `parseInstant`/`ageOf`, this is LENIENT about format on purpose: a daily bar's `t` is a date or a
 * zone-less datetime, not the strict ISO Goga itself writes. The point is to catch "an old daily bar
 * fetched just now is still old market data" — the time of the DATA, not the time of the fetch.
 */
export function marketDataStale(
  timestamp: unknown,
  opts: { now?: number; maxMs?: number } = {},
): { stale: boolean; ageMs: number; message: string } {
  const now = opts.now ?? Date.now()
  const max = opts.maxMs ?? MARKET_DATA_MAX_AGE_MS
  const ms = Date.parse(String(timestamp ?? ''))
  if (!Number.isFinite(ms)) {
    return { stale: true, ageMs: Number.NaN, message: `the market-data timestamp ("${String(timestamp)}") could not be read, so its freshness is unknown` }
  }
  const age = now - ms
  if (age > max) {
    return { stale: true, ageMs: age, message: `the latest price is ${Math.round(age / 86_400_000)} day(s) old, past the ${Math.round(max / 86_400_000)}-day freshness limit — this is stale market data` }
  }
  if (age < -max) {
    return { stale: true, ageMs: age, message: 'the market-data timestamp is in the future, so it cannot be trusted' }
  }
  return { stale: false, ageMs: Math.max(0, age), message: 'fresh' }
}

/** An instant from one clock reading: the wall time, and the monotonic reading taken with it. */
export interface Instant {
  /** ISO-8601 UTC, millisecond precision, always ending `Z`. */
  iso: string
  /** Milliseconds from a monotonic source. Not comparable across processes or restarts. */
  mono: number
}

/** A full ISO-8601 UTC instant with milliseconds: `2026-12-03T12:00:00.000Z`. */
const STRICT_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** The monotonic source. `performance.now` does not move when the wall clock is corrected. */
export function monotonicMs(): number {
  try {
    const p = typeof performance !== 'undefined' ? performance : null
    if (p && typeof p.now === 'function') {
      const t = p.now()
      if (Number.isFinite(t)) return t
    }
  } catch { /* fall through */ }
  // No monotonic source: the wall clock is all there is, and `parseInstant`/`ageOf` still guard it.
  return Date.now()
}

/** True only for a string this code could have written: ISO-8601, UTC, milliseconds. */
export function isStrictUtc(value: unknown): boolean {
  return typeof value === 'string' && STRICT_UTC.test(value)
}

/**
 * Parse an instant strictly. Anything else — a local-format string, a date without a zone, a
 * number, an empty string — returns null, so the caller refuses by name instead of guessing a zone.
 */
export function parseInstant(value: unknown): number | null {
  if (!isStrictUtc(value)) return null
  const ms = Date.parse(value as string)
  return Number.isFinite(ms) ? ms : null
}

/** A wall-clock ISO string in the one format this module accepts. */
export function isoNow(now: Date = new Date()): string {
  return now.toISOString()
}

/** The wall time and the monotonic reading, taken together. */
export function captureInstant(now: Date = new Date(), mono: number = monotonicMs()): Instant {
  return { iso: now.toISOString(), mono }
}

export type AgeProblem = 'unreadable' | 'future' | 'stale'

export type AgeResult =
  | { ok: true; ageMs: number; source: 'monotonic' | 'wall' }
  | { ok: false; problem: AgeProblem; ageMs: number; message: string }

/**
 * How old an instant is, measured so a clock jump cannot change the answer.
 *
 * `at` may be an `Instant` (with a monotonic reading) or a plain stored ISO string. When both ends
 * have a monotonic reading the monotonic difference is used, and the wall clock is not consulted
 * at all. When only the wall clock is available, a negative age beyond `skewMs` is `future` —
 * a timestamp from the future is a clock that moved, and must never read as "fresh".
 */
export function ageOf(
  at: Instant | string | null | undefined,
  opts: { now?: Instant; staleMs?: number; skewMs?: number; what?: string } = {},
): AgeResult {
  const now = opts.now ?? captureInstant()
  const skew = opts.skewMs ?? CLOCK_SKEW_MS
  const what = opts.what ?? 'this time'

  if (at === null || at === undefined) {
    return { ok: false, problem: 'unreadable', ageMs: Number.NaN, message: `${what} is missing, so its age cannot be checked` }
  }

  const atMs = typeof at === 'string' ? parseInstant(at) : Date.parse(at.iso)
  if (atMs === null || !Number.isFinite(atMs)) {
    return {
      ok: false, problem: 'unreadable', ageMs: Number.NaN,
      message: `${what} ("${String(typeof at === 'string' ? at : at.iso)}") is not a full UTC timestamp, so it cannot be trusted`,
    }
  }
  const nowWall = parseInstant(now.iso)
  if (nowWall === null) {
    return { ok: false, problem: 'unreadable', ageMs: Number.NaN, message: 'the current time could not be read' }
  }

  // Monotonic first: if both ends were taken by this process, the wall clock is irrelevant.
  if (typeof at !== 'string' && Number.isFinite(at.mono) && Number.isFinite(now.mono)) {
    const age = now.mono - at.mono
    if (age < -skew) {
      return {
        ok: false, problem: 'future', ageMs: age,
        message: `${what} is ${Math.round(-age / 1000)} seconds in the future on the monotonic clock, which is impossible`,
      }
    }
    return checkStale(Math.max(0, age), opts.staleMs, 'monotonic', what)
  }

  const age = nowWall - atMs
  if (age < -skew) {
    return {
      ok: false, problem: 'future', ageMs: age,
      message: `${what} is ${Math.round(-age / 1000)} seconds in the future, so the clock moved backwards or the stored time is wrong — the figures cannot be trusted`,
    }
  }
  return checkStale(Math.max(0, age), opts.staleMs, 'wall', what)
}

function checkStale(age: number, staleMs: number | undefined, source: 'monotonic' | 'wall', what: string): AgeResult {
  if (staleMs !== undefined && age > staleMs) {
    return {
      ok: false, problem: 'stale', ageMs: age,
      message: `${what} is ${Math.round(age / 1000)} seconds old, past the ${Math.round(staleMs / 1000)}-second limit`,
    }
  }
  return { ok: true, ageMs: age, source }
}

/**
 * Order two instants. Monotonic when both carry one — so the order of two events in this process
 * survives a wall-clock jump — and the wall time otherwise.
 */
export function compareInstants(a: Instant | string, b: Instant | string): number {
  if (typeof a !== 'string' && typeof b !== 'string' && Number.isFinite(a.mono) && Number.isFinite(b.mono)) {
    return a.mono - b.mono
  }
  const am = typeof a === 'string' ? parseInstant(a) : Date.parse(a.iso)
  const bm = typeof b === 'string' ? parseInstant(b) : Date.parse(b.iso)
  if (am === null || bm === null) return Number.NaN
  return am - bm
}

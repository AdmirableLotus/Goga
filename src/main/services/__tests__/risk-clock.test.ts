import { describe, it, expect } from 'vitest'

/**
 * W-01 item 4 — stale, missing and future timestamps are refused by name, and a wall-clock jump
 * cannot change an age. Pure module test.
 *
 *   - only a full ISO-8601 UTC instant with milliseconds parses; a zone-less string is NOT guessed
 *     into the machine's local zone (two machines would disagree about the same stored string);
 *   - a missing or unparseable timestamp is `unreadable`;
 *   - a timestamp from the future is `future` (the clock moved — nothing can be concluded, and it
 *     must never read as "fresh");
 *   - a timestamp past the staleness bound is `stale`;
 *   - when both ends carry a monotonic reading the age is measured on the monotonic clock, so a
 *     wall-clock correction between the two reads changes nothing.
 */

const { isStrictUtc, parseInstant, ageOf, compareInstants, CLOCK_SKEW_MS } = await import('../risk/clock')
type Instant = import('../risk/clock').Instant

const AT = '2026-12-03T12:00:00.000Z'
const wall = (iso: string): Instant => ({ iso, mono: Number.NaN }) // no monotonic → wall-clock path

describe('W-01 item 4 — only a full UTC instant is accepted', () => {
  it('accepts a full ISO-8601 millisecond UTC string', () => {
    expect(isStrictUtc(AT)).toBe(true)
    expect(parseInstant(AT)).toBe(Date.parse(AT))
  })

  it('rejects a zone-less or second-precision string instead of guessing a zone', () => {
    expect(isStrictUtc('2026-12-03 12:00:00')).toBe(false)
    expect(isStrictUtc('2026-12-03T12:00:00Z')).toBe(false) // no milliseconds
    expect(parseInstant('2026-12-03 12:00:00')).toBeNull()
    expect(parseInstant('2026-12-03T12:00:00Z')).toBeNull()
  })

  it('rejects a number, an empty string, null and undefined', () => {
    expect(parseInstant(Date.now())).toBeNull()
    expect(parseInstant('')).toBeNull()
    expect(parseInstant(null)).toBeNull()
    expect(parseInstant(undefined)).toBeNull()
  })
})

describe('W-01 item 4 — age is refused by name on the wall clock', () => {
  it('a missing timestamp is unreadable', () => {
    const r = ageOf(null, { now: wall(AT) })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toBe('unreadable')
  })

  it('a non-UTC stored string is unreadable, not parsed in local time', () => {
    const r = ageOf('2026-12-03 12:00:00', { now: wall(AT) })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toBe('unreadable')
  })

  it('a timestamp from the future is refused — the clock moved backwards', () => {
    // `at` is 12:00 but "now" reads 11:00: the stored time is an hour ahead of the clock.
    const r = ageOf(AT, { now: wall('2026-12-03T11:00:00.000Z') })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toBe('future')
  })

  it('a timestamp past the staleness bound is stale', () => {
    const r = ageOf('2026-12-03T11:00:00.000Z', { now: wall(AT), staleMs: 60_000 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toBe('stale')
  })

  it('a timestamp within the staleness bound is fresh, measured on the wall clock', () => {
    const r = ageOf('2026-12-03T11:59:59.000Z', { now: wall(AT), staleMs: 60_000 })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.source).toBe('wall')
      expect(r.ageMs).toBe(1000)
    }
  })

  it('a future within the small skew tolerance is clamped to zero, not refused', () => {
    const r = ageOf(AT, { now: wall('2026-12-03T11:59:59.000Z'), staleMs: 60_000, skewMs: CLOCK_SKEW_MS })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.ageMs).toBe(0)
  })
})

describe('W-01 item 4 — a monotonic reading makes a wall-clock jump irrelevant', () => {
  it('uses the monotonic difference even when the wall clock disagrees wildly', () => {
    const at: Instant = { iso: AT, mono: 1000 }
    // The wall clock has jumped years into the past, but both ends carry a monotonic reading.
    const now: Instant = { iso: '2000-01-01T00:00:00.000Z', mono: 1500 }
    const r = ageOf(at, { now, staleMs: 60_000 })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.source).toBe('monotonic')
      expect(r.ageMs).toBe(500)
    }
  })

  it('a monotonic age far in the future is still refused', () => {
    const at: Instant = { iso: AT, mono: 5000 }
    const now: Instant = { iso: AT, mono: 1000 }
    const r = ageOf(at, { now })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toBe('future')
  })

  it('compareInstants orders by the monotonic clock when both carry one', () => {
    const a: Instant = { iso: '2030-01-01T00:00:00.000Z', mono: 100 } // later wall time…
    const b: Instant = { iso: '2000-01-01T00:00:00.000Z', mono: 200 } // …but earlier monotonic
    expect(compareInstants(a, b)).toBeLessThan(0) // a is earlier by the monotonic clock
  })

  it('compareInstants falls back to the wall clock for plain strings, and NaN when unparseable', () => {
    expect(compareInstants('2026-12-03T11:00:00.000Z', AT)).toBeLessThan(0)
    expect(Number.isNaN(compareInstants('not a time', AT))).toBe(true)
  })
})

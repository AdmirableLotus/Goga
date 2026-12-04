import { describe, it, expect } from 'vitest'

/**
 * W-01 item 5 — signed quantities are validated, and the number that passes the check is the exact
 * number sent. A negative quantity is refused by name (never folded to its absolute value, which is
 * how an unintended short slips out), a fraction is refused where only whole shares trade (so the
 * venue cannot round it AFTER the risk check), and nothing between the check and the send re-derives
 * the size. Pure module test: these functions touch no broker and no state.
 */

const { validateQuantity, validateNotional, orderQuantityString } = await import('../risk/quantities')

const rules = { symbol: 'AAPL', integerShares: true }

describe('W-01 item 5 — share quantities', () => {
  it('a whole-share order passes and returns the exact number given, unrounded', () => {
    expect(validateQuantity({ qty: 7, rules })).toEqual({ ok: true, qty: 7, source: 'qty' })
  })

  it('a negative quantity is refused by name — a sell is the side, not a minus sign', () => {
    const r = validateQuantity({ qty: -5, rules })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/negative/)
  })

  it('zero is refused because the order would do nothing', () => {
    const r = validateQuantity({ qty: 0, rules })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/zero/)
  })

  it('a fraction is refused where only whole shares trade, so the venue cannot round after the check', () => {
    const r = validateQuantity({ qty: 1.5, rules })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/whole number/)
  })

  it('a non-finite quantity is refused', () => {
    expect(validateQuantity({ qty: Number.NaN, rules }).ok).toBe(false)
    expect(validateQuantity({ qty: Number.POSITIVE_INFINITY, rules }).ok).toBe(false)
  })

  it('a non-number quantity is refused by name, not coerced', () => {
    const r = validateQuantity({ qty: '5' as unknown as number, rules })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/not a number/)
  })

  it('a null quantity means a dollar-amount order and defers to the notional check', () => {
    const r = validateQuantity({ qty: null, rules })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.source).toBe('notional')
      expect(Number.isNaN(r.qty)).toBe(true)
    }
  })

  it('the number that passes is the exact number sent: orderQuantityString does not round it', () => {
    const r = validateQuantity({ qty: 13, rules })
    expect(r.ok).toBe(true)
    if (r.ok) expect(orderQuantityString(r.qty)).toBe('13')
  })

  it('orderQuantityString refuses a non-finite number rather than send a broken size', () => {
    expect(() => orderQuantityString(Number.NaN)).toThrow(/finite/)
  })
})

describe('W-01 item 5 — dollar amounts are validated the same way', () => {
  it('a positive dollar amount passes unrounded', () => {
    expect(validateNotional(1000, 'AAPL')).toEqual({ ok: true, notional: 1000 })
  })

  it('a negative dollar amount is refused — the side carries the direction', () => {
    const r = validateNotional(-1000, 'AAPL')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/negative/)
  })

  it('zero and non-finite dollar amounts are refused by name', () => {
    expect(validateNotional(0, 'AAPL').ok).toBe(false)
    expect(validateNotional(Number.NaN, 'AAPL').ok).toBe(false)
    expect(validateNotional('1000' as unknown, 'AAPL').ok).toBe(false)
  })
})

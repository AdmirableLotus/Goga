/**
 * Share quantities: validated once, sent unchanged.
 *
 * The defect this fixes: the quantity went from the request to the broker body with only a
 * `qty > 0` check at prepare time. Nothing stopped a negative quantity reaching the order body
 * (a `-5` that a `Math.abs` somewhere else made look like a 5), a fractional quantity on a venue
 * that only accepts whole shares, or a size that a later `Number(...)`/`toFixed` step quietly
 * changed AFTER the check, so the order that was risk-checked was not the order that was sent.
 *
 * The rule here: one function decides the quantity, and the exact number it returns is the number
 * written into the order body. There is no rounding step between the check and the send. A value
 * this function refuses never becomes a number.
 *
 * Signed, deliberately: a NEGATIVE quantity is refused by name, never folded to its absolute
 * value. Sign is carried by `side`, and a caller that passes a negative number has a bug that must
 * surface rather than be silently fixed.
 */

export interface QuantityRules {
  /** The instrument's label, for the refusal sentence. */
  symbol: string
  /**
   * Whole shares only. True for stocks and ETFs at Alpaca; false only where the venue genuinely
   * accepts fractions (it does not for the paths in this app, so callers pass true).
   */
  integerShares: boolean
}

export type QuantityOk = { ok: true; qty: number; source: 'qty' | 'notional' }
export type QuantityFail = { ok: false; problem: string }

/**
 * The largest fraction of a share the venue will accept. Zero when fractional orders are not
 * allowed at all; the check refuses anything that is not a whole number in that case.
 */
export const WHOLE_SHARE_EPSILON = 0

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * Decide the share quantity. Returns the number to send, or a named refusal.
 *
 * Deliberately does NOT convert a dollar amount into shares: that conversion needs a price, and a
 * price conversion done here would be a silent rounding that changed the size after the check. A
 * notional order carries its dollar amount to the broker, unrounded, and the broker's own fill
 * decides the share count.
 */
export function validateQuantity(input: {
  /** As given by the caller. `null`/`undefined` means "a dollar amount was given instead". */
  qty?: number | null
  /** The price the order was priced at, for the dollar amount's own check. */
  price?: number
  rules: QuantityRules
}): QuantityOk | QuantityFail {
  const { qty, rules } = input
  const label = rules.symbol || 'this order'

  if (qty === null || qty === undefined) {
    return { ok: true, qty: Number.NaN, source: 'notional' }
  }

  if (typeof qty !== 'number') {
    return { ok: false, problem: `the quantity for ${label} is not a number (it is ${typeof qty}), so the order size is unknown` }
  }
  if (!finite(qty)) {
    return { ok: false, problem: `the quantity for ${label} is not a finite number, so the order size is unknown` }
  }
  if (qty < 0) {
    return {
      ok: false,
      problem: `the quantity for ${label} is negative (${qty}), which is impossible — a sell is expressed by its side, not by a negative quantity, so this looks like a bug`,
    }
  }
  if (qty === 0) {
    return { ok: false, problem: `the quantity for ${label} is zero, so the order would do nothing` }
  }

  if (rules.integerShares) {
    if (!Number.isInteger(qty)) {
      return {
        ok: false,
        problem: `the quantity for ${label} is ${qty}, which is not a whole number of shares — ${label} is traded in whole shares here, so a fraction would be rounded by the venue after the risk check`,
      }
    }
  } else if (Math.abs(Math.round(qty) - qty) <= WHOLE_SHARE_EPSILON) {
    // Whole shares are always fine where fractions are allowed too.
  }

  // The value is exactly what the caller gave: nothing is rounded or abs()'d here.
  return { ok: true, qty, source: 'qty' }
}

/**
 * The quantity that will actually be written into the order body, for the audit line and the
 * tests that check the sent order matches the validated one.
 *
 * Kept separate so the send path cannot build a different string: it always builds it from the
 * number this function returns, and the number is the one `validateQuantity` handed over.
 */
export function orderQuantityString(qty: number): string {
  if (!Number.isFinite(qty)) throw new Error('the order quantity is not a finite number, so it cannot be sent')
  return String(qty)
}

/**
 * The same check for a dollar amount. A negative or zero notional is refused by name, and the value
 * is not rounded: the broker receives the exact figure that was risk-checked.
 */
export function validateNotional(notional: unknown, symbol: string): { ok: true; notional: number } | QuantityFail {
  if (typeof notional !== 'number' || !Number.isFinite(notional)) {
    return { ok: false, problem: `the dollar amount for ${symbol || 'this order'} is not a finite number, so the order size is unknown` }
  }
  if (notional < 0) {
    return { ok: false, problem: `the dollar amount for ${symbol || 'this order'} is negative (${notional}), which is impossible — the side carries the direction` }
  }
  if (notional === 0) {
    return { ok: false, problem: `the dollar amount for ${symbol || 'this order'} is zero, so the order would do nothing` }
  }
  return { ok: true, notional }
}

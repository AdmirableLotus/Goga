import type { PersistedIntent } from './state'

/**
 * What is already committed on one symbol, in dollars.
 *
 * The defect this fixes: a per-symbol cap that only looked at CURRENT positions let a burst of
 * orders each pass on its own. Five $400 orders on one symbol, none filled yet, all saw "no
 * position held" and all went through, ending at five times the cap. Anything already promised to
 * that symbol has to count:
 *
 *   - the position held now,
 *   - buy orders still working at the broker (they will become positions),
 *   - Goga intents prepared or approved but not yet sent,
 *   - and orders Goga itself has just submitted, which the broker may not list for a moment.
 *
 * Sells in flight are counted too, because they are the reason the projected figure can fall back
 * below the cap. A sell cannot be used to justify a buy that would then sit over the cap, though:
 * the reduction is applied only for the order being judged, never banked.
 *
 * Every field is a number or a NaN. A NaN means "this could not be priced", which the gate refuses
 * by name rather than rounding to zero — an order of unknown size must never read as harmless.
 */

export interface SymbolExposure {
  /** The symbol this describes, bare (no slash), upper case. */
  symbol: string
  /** Absolute market value of the position held right now. */
  held: number
  /** Notional of BUY orders working at the broker for this symbol. */
  workingBuys: number
  /** Notional of prepared-but-unsent BUY intents for this symbol. */
  pendingBuys: number
  /** Notional of BUY orders Goga submitted too recently for the broker list to show them. */
  submittedBuys: number
  /** Notional of SELL orders working at the broker for this symbol. */
  workingSells: number
  /** Notional of prepared-but-unsent SELL intents for this symbol. */
  pendingSells: number
}

/** `BTC/USD` and `BTCUSD` are the same instrument to Alpaca; compare on this. */
export function bareSymbol(symbol: string): string {
  return String(symbol ?? '').replace('/', '').toUpperCase()
}

export function sameSymbol(a: string, b: string): boolean {
  return bareSymbol(a) === bareSymbol(b)
}

export function emptyExposure(symbol: string): SymbolExposure {
  return {
    symbol: bareSymbol(symbol),
    held: 0, workingBuys: 0, pendingBuys: 0, submittedBuys: 0, workingSells: 0, pendingSells: 0,
  }
}

/** A position as the paths read it. `value` is the absolute market value. */
export interface ExposurePosition { symbol: string; value: number }

/** A working order, as loosely as any of the three paths can describe one. */
export interface ExposureOrder {
  symbol?: unknown
  side?: unknown
  notional?: unknown
  qty?: unknown
  limit_price?: unknown
  filled_avg_price?: unknown
}

/**
 * The dollar value of a working order. NaN when it cannot be worked out, deliberately: an order
 * whose size is unknown has to refuse the next order on that symbol, not count as nothing.
 */
export function orderNotional(o: ExposureOrder): number {
  const n = Number(o.notional)
  if (Number.isFinite(n) && n > 0) return Math.abs(n)
  const qty = Math.abs(Number(o.qty))
  const px = Number(o.limit_price) || Number(o.filled_avg_price) || 0
  if (Number.isFinite(qty) && qty > 0 && px > 0) return qty * px
  return Number.NaN
}

/**
 * Sum what is already committed on `symbol`.
 *
 * Every input is optional: a path that cannot see one of the sources passes nothing for it, and
 * the refusal text says which source was counted rather than pretending the total is complete.
 */
export function buildSymbolExposure(input: {
  symbol: string
  positions?: ExposurePosition[]
  orders?: ExposureOrder[]
  intents?: PersistedIntent[]
  /** Submissions Goga recorded itself, for buys the broker may not list yet. */
  submitted?: { symbol: string; side: 'buy' | 'sell'; notional: number }[]
}): SymbolExposure {
  const out = emptyExposure(input.symbol)
  const hit = bareSymbol(input.symbol)

  for (const p of input.positions ?? []) {
    if (sameSymbol(String(p.symbol ?? ''), hit)) out.held += Math.abs(Number(p.value))
  }
  for (const o of input.orders ?? []) {
    if (!sameSymbol(String(o.symbol ?? ''), hit)) continue
    const side = String(o.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy'
    const value = orderNotional(o)
    if (side === 'buy') out.workingBuys += value
    else out.workingSells += value
  }
  for (const i of input.intents ?? []) {
    if (i.spent || !sameSymbol(String(i.symbol ?? ''), hit)) continue
    const value = Math.abs(Number(i.notional))
    if (i.side === 'sell') out.pendingSells += value
    else out.pendingBuys += value
  }
  for (const s of input.submitted ?? []) {
    if (!sameSymbol(String(s.symbol ?? ''), hit)) continue
    if (s.side === 'sell') out.workingSells += Math.abs(Number(s.notional))
    else out.submittedBuys += Math.abs(Number(s.notional))
  }
  return out
}

/** Everything that will be committed on the symbol if this order is sent, before this order. */
export function committedBefore(e: SymbolExposure): number {
  return e.held + e.workingBuys + e.pendingBuys + e.submittedBuys
}

/**
 * The exposure on this symbol if the order is sent now.
 *
 * A buy adds to what is already committed. A sell takes away from it, but never below zero: selling
 * more than is held is a new short, and that is not a reduction.
 */
export function projectedExposure(e: SymbolExposure, side: 'buy' | 'sell', notional: number): number {
  const before = committedBefore(e)
  if (side === 'buy') return before + Math.abs(notional)
  const sells = e.workingSells + e.pendingSells
  return Math.max(0, before - sells - Math.abs(notional))
}

/**
 * True when this order makes the position on `symbol` smaller.
 *
 * A sell counts as reducing only when something is actually held and the sell is no larger than
 * the holding. Selling more than is held, or selling a symbol with no position, opens or grows a
 * short and is judged as growth.
 */
export function isReducing(e: SymbolExposure, side: 'buy' | 'sell', notional: number): boolean {
  if (side !== 'sell') return false
  if (!(e.held > 0)) return false
  const n = Math.abs(Number(notional))
  if (!Number.isFinite(n)) return false
  return n <= e.held + 1e-9
}

/** One sentence of arithmetic, for the refusal or the audit line. */
export function describeExposure(e: SymbolExposure): string {
  const parts: string[] = []
  parts.push(`held $${e.held.toFixed(2)}`)
  if (e.workingBuys) parts.push(`+ working buys $${e.workingBuys.toFixed(2)}`)
  if (e.pendingBuys) parts.push(`+ unsent buys $${e.pendingBuys.toFixed(2)}`)
  if (e.submittedBuys) parts.push(`+ just-sent buys $${e.submittedBuys.toFixed(2)}`)
  if (e.workingSells) parts.push(`− working sells $${e.workingSells.toFixed(2)}`)
  if (e.pendingSells) parts.push(`− unsent sells $${e.pendingSells.toFixed(2)}`)
  return parts.join(' ')
}

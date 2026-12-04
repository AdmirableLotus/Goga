import type { PersistedIntent, RiskStateStore } from './state'
import type { OrderReservation } from './state'

export type { OrderReservation }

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
  /** Notional of BUY reservations persisted across restarts for this symbol. */
  reservedBuys: number
  /** Notional of SELL orders working at the broker for this symbol. */
  workingSells: number
  /** Notional of prepared-but-unsent SELL intents for this symbol. */
  pendingSells: number
  /** Notional of SELL reservations persisted across restarts for this symbol. */
  reservedSells: number
  /**
   * Working orders on this symbol whose dollar size could not be worked out. A non-empty list is
   * a refusal: an order of unknown size must never read as harmless.
   */
  unknownOrders: string[]
  // ── Signed share quantities, for sell eligibility (item 3). Used only when `sharesKnown`. ──
  /** True when the caller supplied signed share quantities, so the share-based path is used. */
  sharesKnown: boolean
  /** Net SIGNED shares held: positive long, negative short. A short is never "sellable". */
  heldShares: number
  /** Remaining UNFILLED shares of working SELL orders on this symbol (qty − filled_qty). */
  workingSellShares: number
  /** Shares of unsent SELL intents on this symbol. */
  pendingSellShares: number
  /** Shares of SELL reservations on this symbol. */
  reservedSellShares: number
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
    held: 0, workingBuys: 0, pendingBuys: 0, submittedBuys: 0, reservedBuys: 0,
    workingSells: 0, pendingSells: 0, reservedSells: 0,
    unknownOrders: [],
    sharesKnown: false, heldShares: 0, workingSellShares: 0, pendingSellShares: 0, reservedSellShares: 0,
  }
}

/** A position as the paths read it. `value` is the absolute market value; `shares` is SIGNED. */
export interface ExposurePosition { symbol: string; value: number; shares?: number }

/** A working order, as loosely as any of the three paths can describe one. */
export interface ExposureOrder {
  id?: unknown
  symbol?: unknown
  side?: unknown
  notional?: unknown
  qty?: unknown
  /** Shares already filled on this order, so the UNFILLED remainder can be counted (item 3). */
  filled_qty?: unknown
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
  submitted?: { symbol: string; side: 'buy' | 'sell'; notional: number; orderId?: string | null }[]
  /** Reservations persisted across restarts. */
  reservations?: OrderReservation[]
  /** True when the caller supplied SIGNED share quantities, enabling share-based sell eligibility. */
  sharesKnown?: boolean
}): SymbolExposure {
  const out = emptyExposure(input.symbol)
  const hit = bareSymbol(input.symbol)
  out.sharesKnown = !!input.sharesKnown
  const shareOf = (q: unknown): number => { const n = Number(q); return Number.isFinite(n) ? n : 0 }

  for (const p of input.positions ?? []) {
    if (sameSymbol(String(p.symbol ?? ''), hit)) {
      out.held += Math.abs(Number(p.value))
      if (out.sharesKnown) out.heldShares += shareOf(p.shares) // signed: long +, short −
    }
  }
  for (const o of input.orders ?? []) {
    if (!sameSymbol(String(o.symbol ?? ''), hit)) continue
    const side = String(o.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy'
    const value = orderNotional(o)
    if (!Number.isFinite(value)) {
      // Named, and carried out of the sum: the gate refuses on this rather than adding a NaN that
      // makes every later comparison false.
      out.unknownOrders.push(`a working ${side} order on ${hit}`)
      continue
    }
    if (side === 'buy') out.workingBuys += value
    else {
      out.workingSells += value
      // Only the UNFILLED remainder is still committed to selling (item 3).
      if (out.sharesKnown) out.workingSellShares += Math.max(0, Math.abs(shareOf(o.qty)) - Math.abs(shareOf(o.filled_qty)))
    }
  }
  for (const i of input.intents ?? []) {
    if (i.spent || !sameSymbol(String(i.symbol ?? ''), hit)) continue
    const value = Math.abs(Number(i.notional))
    if (i.side === 'sell') { out.pendingSells += value; if (out.sharesKnown) out.pendingSellShares += Math.abs(shareOf((i as { qty?: unknown }).qty)) }
    else out.pendingBuys += value
  }
  for (const s of input.submitted ?? []) {
    if (!sameSymbol(String(s.symbol ?? ''), hit)) continue
    // A submission whose order the broker already lists, or that a reservation already counts, is
    // the SAME commitment. Counting it twice would shrink the limits for one order.
    const id = s.orderId ?? null
    if (id && ((input.orders ?? []).some(o => String(o.id ?? '') === id) || (input.reservations ?? []).some(r => r.orderId === id))) continue
    if (s.side === 'sell') out.workingSells += Math.abs(Number(s.notional))
    else out.submittedBuys += Math.abs(Number(s.notional))
  }
  for (const r of input.reservations ?? []) {
    if (!sameSymbol(String(r.symbol ?? ''), hit)) continue
    const value = Math.abs(Number(r.notional))
    if (r.side === 'sell') { out.reservedSells += value; if (out.sharesKnown) out.reservedSellShares += Math.abs(shareOf(r.qty)) }
    else out.reservedBuys += value
  }
  return out
}

/**
 * Shares still free to sell, by SIGNED quantity (item 3): a long holding, less every sell share
 * already working (unfilled remainder), unsent or reserved. A flat or SHORT position has zero — a
 * sell against it is growth, never an exit, so it can never be "reducing".
 */
export function sellableShares(e: SymbolExposure): number {
  return Math.max(0, e.heldShares) - (e.workingSellShares + e.pendingSellShares + e.reservedSellShares)
}

/** Everything that will be committed on the symbol if this order is sent, before this order. */
export function committedBefore(e: SymbolExposure): number {
  return e.held + e.workingBuys + e.pendingBuys + e.submittedBuys + e.reservedBuys
}

/** Every sell already promised on this symbol: working at the broker, unsent, or reserved. */
export function sellsCommitted(e: SymbolExposure): number {
  return e.workingSells + e.pendingSells + e.reservedSells
}

/** How much of the holding is still free to sell, in dollars. Never negative. */
export function sellableRemaining(e: SymbolExposure): number {
  return Math.max(0, e.held - sellsCommitted(e))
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
  return Math.max(0, before - sellsCommitted(e) - Math.abs(notional))
}

/**
 * True when this order makes the position on `symbol` smaller.
 *
 * A sell counts as reducing only when the shares are actually free to sell: the holding, less
 * every sell already working, unsent or reserved, must cover this order. Selling more than that
 * spare quantity — or selling a symbol with nothing held — opens or grows a short, and a short is
 * growth, not an exit. This is the fix for two concurrent sells of the same holding both being
 * treated as reductions.
 */
export function isReducing(e: SymbolExposure, side: 'buy' | 'sell', notional: number, qty?: number | null): boolean {
  if (side !== 'sell') return false
  // Share-based when the caller gave signed quantities (item 3): a sell is an exit only when the
  // net LONG shares, less every sell share already committed, cover this order's shares. A short or
  // flat position has no sellable shares, so a sell against it is growth and never reducing.
  if (e.sharesKnown && qty !== null && qty !== undefined && Number.isFinite(qty)) {
    if (!(e.heldShares > 0)) return false
    return Math.abs(Number(qty)) <= sellableShares(e) + 1e-9
  }
  // Dollar fallback for a path that cannot supply share quantities.
  if (!(e.held > 0)) return false
  const n = Math.abs(Number(notional))
  if (!Number.isFinite(n)) return false
  return n <= sellableRemaining(e) + 1e-9
}

/**
 * Every distinct symbol that already occupies a position slot: held, working as a buy at the
 * broker, unsent as a buy intent, or reserved. Sells and spent intents take no slot.
 *
 * The defect this fixes: the slot count was `positions.length + (openOrderNotional > 0 ? 1 : 0)`,
 * so two pending buys on two new symbols counted as one slot and a further buy could take the
 * account past the cap.
 */
export function committedSymbols(input: {
  positions?: ExposurePosition[]
  orders?: ExposureOrder[]
  intents?: PersistedIntent[]
  reservations?: OrderReservation[]
  submitted?: { symbol: string; side: 'buy' | 'sell'; notional: number }[]
}): Set<string> {
  const out = new Set<string>()
  for (const p of input.positions ?? []) {
    if (Number(p.value) > 0) out.add(bareSymbol(String(p.symbol ?? '')))
  }
  for (const o of input.orders ?? []) {
    const side = String(o.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy'
    if (side === 'buy') out.add(bareSymbol(String(o.symbol ?? '')))
  }
  for (const i of input.intents ?? []) {
    if (i.spent || i.side === 'sell') continue
    out.add(bareSymbol(String(i.symbol ?? '')))
  }
  for (const r of input.reservations ?? []) {
    if (r.side === 'buy') out.add(bareSymbol(String(r.symbol ?? '')))
  }
  for (const s of input.submitted ?? []) {
    if (s.side === 'buy') out.add(bareSymbol(String(s.symbol ?? '')))
  }
  out.delete('')
  return out
}

/** One sentence of arithmetic, for the refusal or the audit line. */
export function describeExposure(e: SymbolExposure): string {
  const parts: string[] = []
  parts.push(`held $${e.held.toFixed(2)}`)
  if (e.workingBuys) parts.push(`+ working buys $${e.workingBuys.toFixed(2)}`)
  if (e.pendingBuys) parts.push(`+ unsent buys $${e.pendingBuys.toFixed(2)}`)
  if (e.submittedBuys) parts.push(`+ just-sent buys $${e.submittedBuys.toFixed(2)}`)
  if (e.reservedBuys) parts.push(`+ reserved $${e.reservedBuys.toFixed(2)}`)
  if (e.workingSells) parts.push(`− working sells $${e.workingSells.toFixed(2)}`)
  if (e.pendingSells) parts.push(`− unsent sells $${e.pendingSells.toFixed(2)}`)
  if (e.reservedSells) parts.push(`− reserved sells $${e.reservedSells.toFixed(2)}`)
  return parts.join(' ')
}

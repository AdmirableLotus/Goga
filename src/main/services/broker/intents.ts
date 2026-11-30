import type { OrderIntent } from '../../../shared/broker'
import { SingleUseGate } from '../approval/singleUse'

/**
 * The broker's order-intent book.
 *
 * Every order Goga can send — from the Trading page, from the strategy loop, or from chat —
 * is an intent that sits in this book. Sending is possible only through `take()`, which is
 * `SingleUseGate`'s claim: the intent must be one Goga offered, unexpired, approved by the
 * user, unchanged since it was approved, and unspent.
 *
 * The binding is a fingerprint of the exact order (mode, pair, side, size, type, prices).
 * Approving records that string; taking recomputes it. If anything about the order differs,
 * the take refuses and nothing is sent. A changed order needs its own approval — that is the
 * whole point of the gate, and it is why this lives in one small class that can be tested
 * with an injected clock and no broker, no network and no Electron.
 */

const INTENT_TTL_MS = 120_000

/** Everything that makes this order what it is. Two orders with different values here are
 *  different orders, and an approval for one must not authorise the other. */
export function intentFingerprint(i: Pick<OrderIntent,
  'mode' | 'symbol' | 'side' | 'qty' | 'notional' | 'orderType' | 'limitPrice'
  | 'estimatedPrice' | 'stopPrice' | 'takeProfit'
>): string {
  const n = (v: number | null) => (v === null || v === undefined ? '-' : String(v))
  return [
    i.mode, i.symbol, i.side, n(i.qty), n(i.notional), i.orderType,
    n(i.limitPrice), n(i.estimatedPrice), n(i.stopPrice), n(i.takeProfit),
  ].join('|')
}

export const INTENT_MESSAGES = {
  unknown: 'that order intent is unknown or has expired — prepare it again',
  spent: 'that order intent has already been sent once. An approval works once — prepare a new order if you want another',
  notApproved: 'this order has not been approved by you, so nothing was sent',
  expired: 'that order intent expired — prepare it again',
  changed: 'that order changed after you approved it, so nothing was sent. Prepare it again and approve the new one',
  approved: 'Approved. Sending this exact order once.',
  denied: 'Order discarded. Nothing was sent.',
} as const

export interface BookResult {
  ok: boolean
  message: string
  intent: OrderIntent | null
}

export class IntentBook {
  private gate: SingleUseGate<OrderIntent>

  constructor(now: () => number = () => Date.now(), ttlMs = INTENT_TTL_MS) {
    this.gate = new SingleUseGate<OrderIntent>(intentFingerprint, now, ttlMs)
  }

  /** Hold a prepared intent. Nothing is approved and nothing is sent. */
  offer(intent: OrderIntent): OrderIntent {
    return this.gate.offer(intent)
  }

  /** Record the user's decision about one exact intent. Approving binds to that intent only. */
  decide(intentId: string, approved: boolean): BookResult {
    // Keep hold of what was on the book, so a denial can still be audited and reported.
    const known = this.gate.peek(intentId)?.item ?? null
    const r = this.gate.decide(intentId, approved, {
      unknown: INTENT_MESSAGES.unknown,
      spent: INTENT_MESSAGES.spent,
      expired: INTENT_MESSAGES.expired,
      approved: INTENT_MESSAGES.approved,
      denied: INTENT_MESSAGES.denied,
    })
    return { ok: r.ok, message: r.message, intent: r.item ?? known }
  }

  /** Spend the approval. The only way an intent may be sent. Refuses, and sends nothing,
   *  unless the intent is known, approved, unexpired, unchanged and unspent. */
  take(intentId: string): BookResult {
    const r = this.gate.claim(intentId, undefined, {
      unknown: INTENT_MESSAGES.unknown,
      spent: INTENT_MESSAGES.spent,
      notApproved: INTENT_MESSAGES.notApproved,
      expired: INTENT_MESSAGES.expired,
      changed: INTENT_MESSAGES.changed,
    })
    return { ok: r.ok, message: r.message, intent: r.item }
  }

  /** What the book holds for one id, for showing the user whether it is still live. */
  peek(intentId: string): { intent: OrderIntent; approved: boolean; spent: boolean; expired: boolean } | null {
    const p = this.gate.peek(intentId)
    return p ? { intent: p.item, approved: p.approved, spent: p.spent, expired: p.expired } : null
  }

  /** Every intent still worth showing: unspent and unexpired, newest first. */
  list(): { intent: OrderIntent; approved: boolean; spent: boolean; expired: boolean }[] {
    return this.gate.list()
      .filter(p => !p.spent && !p.expired)
      .map(p => ({ intent: p.item, approved: p.approved, spent: p.spent, expired: p.expired }))
      .sort((a, b) => Date.parse(b.intent.createdAt) - Date.parse(a.intent.createdAt))
  }

  clear(): void { this.gate.clear() }
}

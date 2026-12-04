import { describeReconcile, reconcileReservations, type ClientOrderLookup } from './reservations'
import type { OpenOrderLike } from './reservations'
import type { RiskStateStore } from './state'

/**
 * The SHARED reconciliation prerequisite (item 6).
 *
 * Every execution path — the broker door, the automatic trader / practice desk, and the venue
 * loop — must see a SUCCESSFUL reservation reconcile for an account before it sends anything. This
 * one module holds that per-mode gate so the three paths cannot each keep their own and disagree.
 *
 *   - `ensureReconciled` runs the reconcile once and remembers success; a path calls it before every
 *     send and refuses when it is not ok.
 *   - Concurrent callers (a startup race, two orders raised in the same tick) share ONE in-flight
 *     reconcile and all await its result, so the broker is not hit twice and no send slips past
 *     while the first reconcile is still running.
 *   - Failure leaves the gate CLOSED, so the next send tries again rather than trading on an
 *     un-reconciled book. Success leaves it open until `resetReconcileGate` (a fresh process, or a
 *     test, starts closed again).
 */

type Mode = 'paper' | 'live'

const reconciled: Record<Mode, boolean> = { paper: false, live: false }
const inflight: Partial<Record<Mode, Promise<{ ok: boolean; message: string }>>> = {}

/** Whether a reconcile has successfully landed for this mode since the gate was last reset. */
export function isReconciled(mode: Mode): boolean {
  return reconciled[mode]
}

/** Record a reconcile result against the gate (used by a reconcile that ran outside `ensureReconciled`). */
export function markReconciled(mode: Mode, ok: boolean): void {
  reconciled[mode] = ok
}

/** Reset the gate (a new process starts closed; tests reset between cases). */
export function resetReconcileGate(mode?: Mode): void {
  if (mode) { reconciled[mode] = false; delete inflight[mode] }
  else { reconciled.paper = false; reconciled.live = false; delete inflight.paper; delete inflight.live }
}

/**
 * Ensure a reconcile has landed for `mode`, running `run` once if not. Concurrent callers share the
 * same in-flight reconcile. The gate opens only on a successful, PERSISTED reconcile.
 */
export async function ensureReconciled(mode: Mode, run: () => Promise<{ ok: boolean; message: string }>): Promise<{ ok: boolean; message: string }> {
  if (reconciled[mode]) return { ok: true, message: 'already reconciled' }
  if (!inflight[mode]) {
    inflight[mode] = (async () => {
      try {
        const r = await run()
        reconciled[mode] = r.ok
        return r
      } finally {
        delete inflight[mode]
      }
    })()
  }
  return inflight[mode]!
}

/** The minimal broker client the reconcile needs: every path's AlpacaClient satisfies it. */
export interface ReconcileClient {
  orders(mode: Mode, status: 'open' | 'all', limit: number): Promise<OpenOrderLike[]>
  orderByClientId(mode: Mode, clientOrderId: string): Promise<OpenOrderLike | null>
}

/**
 * Perform ONE reconcile for a mode through a given broker client and state store. Reads the full
 * recent order set (across every status) and resolves ambiguous reservations definitively by the
 * durable client order id. Returns ok only when the reconciled book was persisted; any broker-read
 * or write failure is ok:false, which keeps the gate closed and blocks sends.
 */
export async function performReconcile(mode: Mode, client: ReconcileClient, store: RiskStateStore): Promise<{ ok: boolean; message: string }> {
  try {
    const [open, all] = await Promise.all([client.orders(mode, 'open', 200), client.orders(mode, 'all', 200)])
    const seen = new Map<string, OpenOrderLike>()
    for (const o of [...all, ...open]) { const id = String((o as { id?: unknown })?.id ?? ''); if (id) seen.set(id, o) }
    const lookupByClientId: ClientOrderLookup = async (cid: string) => {
      try { return await client.orderByClientId(mode, cid) }
      catch { return 'unknown' }
    }
    const out = await reconcileReservations(store, [...seen.values()], { mode, lookupByClientId })
    if (!out.ok) return { ok: false, message: `reservations could not be reconciled and persisted (${out.problem}); new ${mode} orders are blocked until this succeeds` }
    return { ok: true, message: describeReconcile(out) }
  } catch (err) {
    return { ok: false, message: `the broker's orders could not be read (${err instanceof Error ? err.message : String(err)}); new ${mode} orders are blocked until reconciliation succeeds` }
  }
}

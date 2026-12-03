/**
 * One submission at a time, per process.
 *
 * The defect this fixes: `sendOrder` read equity, positions and open orders, awaited three
 * network calls, then decided. Two orders on the same symbol could both read "nothing held",
 * both pass, and both be sent — each individually inside the cap, together over it. The read
 * and the decision were not one step.
 *
 * A promise-chain mutex makes the whole read-decide-send sequence one step: the second caller
 * waits for the first to finish, so it reads the state AFTER the first order was sent, and sees
 * it. This is deliberately not a database: it serialises submissions inside one Goga process.
 * Two separate Goga processes on the same account are not covered, and the account-level caps
 * would then be the only protection. That limit is stated in the report rather than hidden.
 */

let tail: Promise<unknown> = Promise.resolve()
let depth = 0

/** Run `fn` with no other submission inside its own await boundaries. */
export async function withSubmissionLock<T>(fn: () => Promise<T>): Promise<T> {
  const mine = tail.then(() => fn())
  // The chain must not break when a caller throws: swallow here, the caller still sees the error.
  tail = mine.then(() => undefined, () => undefined)
  depth++
  try {
    return await mine
  } finally {
    depth--
  }
}

/** How many submissions are queued or running. For a diagnostic; never a decision input. */
export function submissionLockDepth(): number {
  return depth
}

/** Test-only: wait for the queue to drain. */
export async function submissionLockIdle(): Promise<void> {
  await tail
}

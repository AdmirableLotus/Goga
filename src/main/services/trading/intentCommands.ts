/**
 * The two sentences chat needs to talk about an order safely.
 *
 * `PLACE_IT` recognises "place it" after a plan was shown. In the orchestrator that now means
 * PREPARE the exact order as an intent — it does not send anything.
 *
 * `parseIntentApproval` recognises the press. It deliberately requires the message to name the
 * intent id that was shown, so a bare "yes", "do it" or "place it" can never approve an order
 * the user has not seen with its pair, side, size, prices and id. The id is checked against a
 * UUID shape so a rambling sentence that happens to contain a hex-looking word is not taken as
 * an approval either.
 */

/** "place it", "submit the order", "execute this plan" — the request to act on a shown plan. */
export const PLACE_IT = /^\s*(?:please\s+)?(place|submit|execute|take|confirm|go\s+ahead\s+with|do)\s+(?:it|the\s+(?:trade|order|plan))\s*[.!]?\s*$/i

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * "approve 3f2a…-…", "send it, intent 3f2a…", "deny 3f2a…". Returns the id and the decision, or
 * null when the message does not name an intent id with a decision word.
 */
export function parseIntentApproval(message: string): { intentId: string; approved: boolean } | null {
  const text = String(message ?? '').trim()
  if (!text || text.length > 300) return null
  const id = text.match(UUID)?.[0]
  if (!id) return null
  // A denial must be explicit; anything that names the id with an approve/send word is the press.
  if (/\b(deny|denied|discard|reject|cancel|don'?t|do\s+not|no)\b/i.test(text)) {
    return /\b(approve|approved|send|sent|place|submit|execute|confirm)\b/i.test(text) ? null : { intentId: id.toLowerCase(), approved: false }
  }
  if (/\b(approve|approved|send|sent|place|submit|execute|confirm|go\s+ahead|yes)\b/i.test(text)) {
    return { intentId: id.toLowerCase(), approved: true }
  }
  return null
}

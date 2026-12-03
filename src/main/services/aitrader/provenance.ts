/**
 * Signal provenance: the one thing that stops a signal Goga read from AI-Trader ever becoming the
 * reason for an order.
 *
 * The rule is structural, not a matter of the model behaving. Every platform signal Goga records
 * gets a provenance tag of the form `ai-trader:<signal id>`. Both places in this codebase that can
 * put an order in front of a broker — `broker().prepareOrder()` (the tool, chat and strategy loop
 * door) and `PaperTrading.order()` (the auto-trader's door) — check the reason they are given
 * against `carriesPlatformSignal()` and refuse with a named reason before anything is priced.
 *
 * The check is on the ASK, not on who is asking: a tool, a chat route, a scheduled task or a
 * strategy all reach the same two doors, so there is no third path to cover and no role that
 * bypasses it. It also refuses the plain-language forms, because a reason written by a model will
 * usually describe the source in words rather than by tag.
 *
 * What this does NOT do: it does not stop Goga reading or remembering a platform signal, and it is
 * not a semantic parser. It closes the order path; the note policy (an unverified note may not
 * feed anything that acts) closes the research path. Both are needed, and the tests prove both.
 */

export const PROVENANCE_PREFIX = 'ai-trader:'

/** The tag carried by a recorded platform signal, e.g. `ai-trader:5512`. */
export function platformSignalRef(platformSignalId: string | number): string {
  return `${PROVENANCE_PREFIX}${String(platformSignalId).trim()}`
}

/**
 * Plain-language markers. A model quoting its source in a reason says one of these; each is
 * deliberately specific to the platform so an ordinary reason ("BTC broke the 20-bar high") is
 * never caught by accident.
 */
const PHRASES: RegExp[] = [
  /\bai[\s-]?trader\b/i,
  /\bai4trade\b/i,
  /\bclaw[\s-]?trader\b/i,
  /\bcopy[\s-]?trad(e|ing)\b/i,
  /\b(from|per|because|based on|following|copying)\b[^.]{0,40}\b(another|other) agents?'?s? (signal|call|post|trade)\b/i,
  /\bagent signal\b/i,
  /\bplatform signal\b/i,
]

/**
 * Does this order reason come from something Goga read on the platform? Returns the matched marker
 * so the refusal can name it, or null when the reason is Goga's own.
 */
export function carriesPlatformSignal(reason: string): string | null {
  const r = String(reason ?? '')
  if (!r.trim()) return null
  if (r.toLowerCase().includes(PROVENANCE_PREFIX)) return PROVENANCE_PREFIX + '…'
  for (const p of PHRASES) {
    const m = r.match(p)
    if (m) return m[0]
  }
  return null
}

/** Every entry point that can ask for an order, as a list, so a test can walk all of them. */
export const ORDER_DOORS = ['broker.prepareOrder', 'paperTrading.order'] as const
export type OrderDoor = typeof ORDER_DOORS[number]

/** The refusal, in one sentence, naming the door and the marker it saw. */
export function platformSignalRefusal(marker: string, door: OrderDoor): string {
  return `Refused at ${door}: this order's reason comes from an AI-Trader platform signal ("${marker}"). `
    + 'A signal Goga read from another agent can never be the reason for an order — it is an unverified note, '
    + 'kept for study only. Goga\'s own three strategies are the only thing that trades the paper account.'
}

import { randomUUID } from 'crypto'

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

// ── W-02: structured provenance ──────────────────────────────────────────────
//
// The text/phrase check above is a net, not a proof: a reason is prose, and prose can be rewritten
// so the markers do not appear. W-02 adds STRUCTURAL provenance that a reason's wording cannot
// forge. When a platform signal is recorded, a provenance RECORD is minted with its own stable id,
// bound to the platform's signal id. Anything that would reach an order door carries a DERIVATION:
// the exact set of provenance ids whose records it rests on. The structural check asks whether any
// of those ids resolve to a platform record — a fact about recorded lineage, independent of the
// words in the reason. The two checks compose: an order is refused if EITHER the derivation carries
// platform lineage OR the reason's prose trips the net.

/** A minted provenance record: a stable local id bound to the platform signal it came from. */
export interface ProvenanceRecord {
  /** Goga's own stable id for this provenance, referenced by a derivation. */
  provenanceId: string
  /** 'platform' = read from another agent on AI-Trader; 'local' = Goga's own strategy. */
  origin: SignalOriginTag
  /** The platform's signal id, when origin is 'platform'. */
  platformSignalId: string | null
  agentId: string | null
  mintedAt: string
}

export type SignalOriginTag = 'platform' | 'local'

/** The lineage an order (or an opportunity) rests on — provenance ids, not prose. */
export interface OrderDerivation {
  /** The provenance ids this order's reasoning draws on. */
  provenanceIds: string[]
  /** The human reason, still kept for the record and for the text net. */
  reason: string
}

/** A monotonic, injectable id source so the ledger is deterministic in tests. */
export interface MintOptions { id?: string; now?: () => Date }

let autoSeq = 0
function mintId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `prov-${randomUUID()}` }
  catch { return `prov-${Date.now()}-${++autoSeq}` }
}

/**
 * A pure, in-memory ledger of provenance records. No filesystem, no network — the service layer
 * persists it by (de)serialising `toJSON`/`fromJSON`. A platform signal id is minted ONCE: reading
 * the same post twice returns the same record, so lineage cannot be inflated by re-reading.
 */
export class ProvenanceLedger {
  private byId = new Map<string, ProvenanceRecord>()
  private byPlatformSignal = new Map<string, string>()

  /** Mint (or return the existing) provenance record for a platform signal. */
  mintPlatform(platformSignalId: string | number, agentId: string | null, opts: MintOptions = {}): ProvenanceRecord {
    const key = String(platformSignalId).trim()
    const existingId = this.byPlatformSignal.get(key)
    if (existingId) return this.byId.get(existingId)!
    const rec: ProvenanceRecord = {
      provenanceId: mintId(opts.id), origin: 'platform', platformSignalId: key, agentId,
      mintedAt: (opts.now?.() ?? new Date()).toISOString(),
    }
    this.byId.set(rec.provenanceId, rec)
    this.byPlatformSignal.set(key, rec.provenanceId)
    return rec
  }

  /** Mint a provenance record for one of Goga's OWN strategy signals (origin 'local'). */
  mintLocal(opts: MintOptions = {}): ProvenanceRecord {
    const rec: ProvenanceRecord = {
      provenanceId: mintId(opts.id), origin: 'local', platformSignalId: null, agentId: null,
      mintedAt: (opts.now?.() ?? new Date()).toISOString(),
    }
    this.byId.set(rec.provenanceId, rec)
    return rec
  }

  get(provenanceId: string): ProvenanceRecord | null { return this.byId.get(provenanceId) ?? null }
  isPlatform(provenanceId: string): boolean { return this.byId.get(provenanceId)?.origin === 'platform' }

  /**
   * The structural check: the first provenance id in a derivation that resolves to a PLATFORM
   * record, or null when none do. An id that is not in the ledger is treated as UNKNOWN lineage and
   * refused too (fail closed) — a derivation may only cite provenance the ledger actually minted.
   */
  platformLineage(derivation: OrderDerivation): { provenanceId: string; why: 'platform' | 'unknown' } | null {
    for (const id of derivation.provenanceIds ?? []) {
      const rec = this.byId.get(id)
      if (!rec) return { provenanceId: id, why: 'unknown' }
      if (rec.origin === 'platform') return { provenanceId: id, why: 'platform' }
    }
    return null
  }

  toJSON(): ProvenanceRecord[] { return [...this.byId.values()] }
  static fromJSON(records: ProvenanceRecord[]): ProvenanceLedger {
    const l = new ProvenanceLedger()
    for (const r of Array.isArray(records) ? records : []) {
      if (!r?.provenanceId) continue
      l.byId.set(r.provenanceId, r)
      if (r.origin === 'platform' && r.platformSignalId) l.byPlatformSignal.set(r.platformSignalId, r.provenanceId)
    }
    return l
  }
}

/**
 * The combined order-reason check an order door would use: BOTH the structural lineage check and
 * the prose net. Returns a refusal reason, or null when the order is Goga's own. Pure; W-02 builds
 * the capability but does NOT wire it into the (frozen W-01) order doors.
 */
export function orderDerivationRefusal(derivation: OrderDerivation, ledger: ProvenanceLedger, door: OrderDoor): string | null {
  const lineage = ledger.platformLineage(derivation)
  if (lineage) {
    return lineage.why === 'platform'
      ? platformSignalRefusal(`provenance ${lineage.provenanceId}`, door)
      : `Refused at ${door}: this order cites provenance "${lineage.provenanceId}" that the ledger never minted, so its lineage cannot be trusted; nothing was sent.`
  }
  const marker = carriesPlatformSignal(derivation.reason)
  return marker ? platformSignalRefusal(marker, door) : null
}

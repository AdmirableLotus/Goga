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

/** A deep-frozen provenance record: once minted it cannot be mutated (trusted provenance is immutable). */
function freezeRecord(rec: ProvenanceRecord): ProvenanceRecord { return Object.freeze({ ...rec }) }

/** Validate a record's shape, or throw. Platform records MUST carry a platform signal id; local ones MUST NOT. */
function validateRecord(r: unknown): ProvenanceRecord {
  const o = r as Partial<ProvenanceRecord>
  if (!o || typeof o.provenanceId !== 'string' || !o.provenanceId.trim()) throw new Error('malformed provenance record: missing provenanceId')
  if (o.origin !== 'platform' && o.origin !== 'local') throw new Error(`malformed provenance record ${o.provenanceId}: origin must be "platform" or "local"`)
  if (o.origin === 'platform' && !(typeof o.platformSignalId === 'string' && o.platformSignalId.trim())) throw new Error(`malformed provenance record ${o.provenanceId}: a platform record must carry a platformSignalId`)
  if (o.origin === 'local' && o.platformSignalId != null) throw new Error(`malformed provenance record ${o.provenanceId}: a local record must not carry a platformSignalId`)
  if (typeof o.mintedAt !== 'string' || Number.isNaN(Date.parse(o.mintedAt))) throw new Error(`malformed provenance record ${o.provenanceId}: mintedAt must be a valid timestamp`)
  return { provenanceId: o.provenanceId.trim(), origin: o.origin, platformSignalId: o.origin === 'platform' ? o.platformSignalId!.trim() : null, agentId: o.agentId ?? null, mintedAt: o.mintedAt }
}

/**
 * A pure, in-memory ledger of IMMUTABLE provenance records. No filesystem, no network — the service
 * layer persists it by (de)serialising `toJSON`/`fromJSON`. A platform signal id is minted ONCE:
 * reading the same post twice returns the same record. Duplicate ids, origin reassignment and
 * malformed records are all refused (fail closed), so lineage can never be forged or inflated.
 */
export class ProvenanceLedger {
  private byId = new Map<string, ProvenanceRecord>()
  private byPlatformSignal = new Map<string, string>()

  /** Insert a validated record, refusing a duplicate id or a reassigned origin for a known signal. */
  private register(rec: ProvenanceRecord): ProvenanceRecord {
    if (this.byId.has(rec.provenanceId)) throw new Error(`duplicate provenance id "${rec.provenanceId}"`)
    if (rec.origin === 'platform' && rec.platformSignalId) {
      const existing = this.byPlatformSignal.get(rec.platformSignalId)
      if (existing && existing !== rec.provenanceId) throw new Error(`platform signal "${rec.platformSignalId}" is already minted as "${existing}"; a signal's provenance cannot be reassigned`)
    }
    const frozen = freezeRecord(rec)
    this.byId.set(frozen.provenanceId, frozen)
    if (frozen.origin === 'platform' && frozen.platformSignalId) this.byPlatformSignal.set(frozen.platformSignalId, frozen.provenanceId)
    return frozen
  }

  /** Mint (or return the existing) provenance record for a platform signal. */
  mintPlatform(platformSignalId: string | number, agentId: string | null, opts: MintOptions = {}): ProvenanceRecord {
    const key = String(platformSignalId).trim()
    if (!key) throw new Error('a platform provenance record needs a platform signal id')
    const existingId = this.byPlatformSignal.get(key)
    if (existingId) {
      // Re-reading the same post returns the SAME record. A caller forcing a different id is refused.
      if (opts.id && opts.id.trim() !== existingId) throw new Error(`platform signal "${key}" is already minted as "${existingId}"; it cannot be re-minted under a new id`)
      return this.byId.get(existingId)!
    }
    return this.register(validateRecord({
      provenanceId: mintId(opts.id), origin: 'platform', platformSignalId: key, agentId: agentId ?? null,
      mintedAt: (opts.now?.() ?? new Date()).toISOString(),
    }))
  }

  /** Mint a provenance record for one of Goga's OWN strategy signals (origin 'local'). */
  mintLocal(opts: MintOptions = {}): ProvenanceRecord {
    return this.register(validateRecord({
      provenanceId: mintId(opts.id), origin: 'local', platformSignalId: null, agentId: null,
      mintedAt: (opts.now?.() ?? new Date()).toISOString(),
    }))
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

  toJSON(): ProvenanceRecord[] { return [...this.byId.values()].map(r => ({ ...r })) }

  /**
   * Strictly rebuild a ledger from serialized records. Throws on a malformed record, a duplicate
   * id, or an origin reassignment — invalid evidence is never silently dropped or coerced.
   */
  static fromJSON(records: unknown): ProvenanceLedger {
    if (!Array.isArray(records)) throw new Error('provenance ledger must deserialize from an array')
    const l = new ProvenanceLedger()
    for (const r of records) l.register(validateRecord(r))
    return l
  }
}

/**
 * The combined order-reason check an order door would use. Trusted provenance is MANDATORY: an
 * order must cite the provenance it rests on. Returns a refusal reason, or null when the order is
 * Goga's own, built only from known local provenance. Pure; W-02 builds the capability but does NOT
 * wire it into the (frozen W-01) order doors.
 */
export function orderDerivationRefusal(derivation: OrderDerivation, ledger: ProvenanceLedger, door: OrderDoor): string | null {
  const ids = (derivation.provenanceIds ?? []).filter(id => String(id ?? '').trim())
  if (!ids.length) {
    // Missing lineage. The prose net still speaks first, so a reason that names the platform is
    // refused as such; otherwise the order is refused for citing no provenance at all.
    const marker = carriesPlatformSignal(derivation.reason)
    return marker
      ? platformSignalRefusal(marker, door)
      : `Refused at ${door}: this order cites no provenance, so its lineage cannot be trusted; an order must rest on recorded provenance. Nothing was sent.`
  }
  const lineage = ledger.platformLineage(derivation)
  if (lineage) {
    return lineage.why === 'platform'
      ? platformSignalRefusal(`provenance ${lineage.provenanceId}`, door)
      : `Refused at ${door}: this order cites provenance "${lineage.provenanceId}" that the ledger never minted, so its lineage cannot be trusted; nothing was sent.`
  }
  const marker = carriesPlatformSignal(derivation.reason)
  return marker ? platformSignalRefusal(marker, door) : null
}

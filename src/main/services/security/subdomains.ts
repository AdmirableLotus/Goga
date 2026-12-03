/**
 * Subdomain grants, read from the programme's own words.
 *
 * A programme can list one asset and widen it in prose. Cantina's page says, verbatim:
 *
 *   "https://cantina.xyz and its subdomains are eligible for rewards."
 *
 * Goga's importer keeps only asset identifiers, so `bounties.cantina.xyz` — where the entire
 * Cantina application actually runs — was refused as "not cantina.xyz". That is not a conservative
 * refusal, it is a wrong one: it refuses a host the programme explicitly allows, and it makes the
 * authenticated surface unreachable. It also split that very sentence into separate entries, so the
 * URL and the widening phrase do not sit together in any single stored field.
 *
 * So the parse works on the programme's PROSE, rejoined, and anchors on the phrase:
 *
 *   - find each "its subdomains" phrase,
 *   - look BACKWARD in the same sentence for the nearest http(s) URL,
 *   - grant that one host its strict subdomains, carrying the sentence as the quote.
 *
 * Two things are refused on purpose: a phrase with no URL before it grants nothing (it names no
 * host), and a sentence that says the host is NOT eligible is skipped even if it says "subdomains".
 * Nothing here carries a list of known hosts — a programme that never writes the phrase widens
 * nothing at all.
 */

/** One host whose subdomains a programme's own text places inside the scope. */
export interface SubdomainGrant {
  /** The host the programme named, lower-case, no scheme, no `www.`, no trailing dot. */
  host: string
  /** The programme's own sentence, so the user can read the words that granted it. */
  quote: string
}

/** The phrase that widens a URL to its subdomains, in the forms programmes actually write. */
const WIDEN_RE = /\bits\s+sub-?domains?\b/gi

/** A URL in programme prose. Host only; the scheme is required so bare words do not match. */
const URL_RE = /https?:\/\/([a-z0-9.-]+)/gi

/** A sentence the host is explicitly denied in, which outranks any widening. */
const DENY_RE = /\bnot\s+(?:be\s+)?(?:eligible|in\s+scope|covered)\b|\bout\s+of\s+scope\b|\bexcluded\b/i

/** Split rejoined prose into sentences, keeping their text. Punctuation is often lost at import. */
function sentences(text: string): string[] {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return []
  // A URL ends without punctuation; joining "https://a.xyz" + "and its subdomains…" must stay whole,
  // so a period only ends a sentence when it is followed by a space and something sentence-like.
  return flat.split(/(?<=[.!?])\s+(?=["'(A-Z]|\b[A-Z])/).map(s => s.trim()).filter(Boolean)
}

/** Normalise a host the way scope matching does. `www.` is kept: it is a real subdomain here. */
function normHost(h: string): string {
  return String(h ?? '').toLowerCase().replace(/\.$/, '')
}

/** The host a programme named, with a leading `www.` dropped so both spellings map to one grant. */
function grantHost(h: string): string {
  return normHost(h).replace(/^www\./, '')
}

/**
 * Every host a piece of programme text widens to its subdomains.
 *
 * The anchor is the phrase, and only text BEFORE it in the same sentence can name the host. That is
 * what keeps a URL mentioned later from being widened by an earlier phrase, which is the mistake
 * worth avoiding here: granting too much scope is the one error that cannot be undone.
 */
export function parseSubdomainGrants(text: string): SubdomainGrant[] {
  const out: SubdomainGrant[] = []
  const seen = new Set<string>()

  for (const sentence of sentences(text)) {
    if (DENY_RE.test(sentence)) continue

    // Every URL occurrence with its position, so a phrase can find the nearest one before it.
    const urls: { host: string; at: number }[] = []
    for (const m of sentence.matchAll(URL_RE)) {
      const host = grantHost(m[1])
      if (!host || host.includes('*')) continue
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) continue
      urls.push({ host, at: m.index ?? 0 })
    }
    if (!urls.length) continue

    for (const phrase of sentence.matchAll(WIDEN_RE)) {
      const at = phrase.index ?? 0
      // The nearest URL that starts before the phrase.
      const before = urls.filter(u => u.at < at).sort((a, b) => b.at - a.at)[0]
      if (!before) continue
      // The URL and the phrase must be close: a stray URL half a sentence away is not "its".
      const between = sentence.slice(before.at, at)
      if (between.length > 80) continue
      if (seen.has(before.host)) continue
      seen.add(before.host)
      // Keep the quote short enough to read in an approval: from the host to the end of the phrase.
      const quote = sentence.slice(before.at, Math.min(sentence.length, at + phrase[0].length + 60)).trim()
        .replace(/\s+\S{0,12}$/, '')  // drop a trailing word cut mid-way by the cap
        .trim()
      out.push({ host: before.host, quote })
    }
  }
  return out
}

/** True when `host` is a strict subdomain of `base` — one label deeper or more, never the base. */
export function isStrictSubdomain(host: string, base: string): boolean {
  const h = normHost(host)
  const b = normHost(base)
  if (!h || !b || h === b) return false
  return h.endsWith(`.${b}`)
}

/**
 * The grant that covers a host, if the programme's own text makes one.
 *
 * Only strict subdomains widen: the base host is covered (or not) by the asset itself, and
 * returning null for the base keeps this from silently duplicating a rule that may be a deny.
 */
export function grantCovering(host: string, grants: SubdomainGrant[]): SubdomainGrant | null {
  for (const g of grants) {
    if (isStrictSubdomain(host, g.host)) return g
  }
  return null
}

/**
 * Collect every grant a programme carries, from every field that holds its own words.
 *
 * `notes` and `policy` are quotes the import kept. `exclusions` entries are the programme's prose
 * as the importer split it — for Cantina that is where this very sentence landed, broken in two, so
 * the parts are rejoined before parsing. Reading all of them is what makes the grant findable
 * whichever field the importer happened to choose.
 */
export function programmeSubdomainGrants(program: {
  policy?: string
  notes?: string
  exclusions?: { category?: string; details?: string }[]
} | null): SubdomainGrant[] {
  if (!program) return []
  const parts: string[] = [String(program.policy ?? ''), String(program.notes ?? '')]
  // Rejoin in the order the importer stored them: the URL and its widening phrase were split into
  // consecutive entries, so adjacent entries have to be read as one sentence.
  for (const e of program.exclusions ?? []) {
    const details = String(e?.details ?? '').trim()
    if (details) parts.push(details)
  }
  const out: SubdomainGrant[] = []
  const seen = new Set<string>()
  for (const g of parseSubdomainGrants(parts.join(' '))) {
    if (seen.has(g.host)) continue
    seen.add(g.host)
    out.push(g)
  }
  return out
}

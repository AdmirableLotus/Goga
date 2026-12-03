/**
 * The authenticated hunt: working a bounty INSIDE the user's own signed-in session.
 *
 * The public surface of Cantina was swept before this existed and came back clean six times over.
 * What it could not reach is the part behind the login — the researcher's own workspace, findings,
 * drafts, attachments, notifications and balance — which is where object-level bugs actually live.
 * This module is the procedure for that, and it is a capability rather than a script so it becomes
 * part of how Goga works a bounty.
 *
 * WHAT IT IS ALLOWED TO DO, and this is the whole safety model:
 *
 *   - It only ever issues GETs, and only to hosts the programme's own rule places in scope
 *     (the caller's scope resolver decides that, per request).
 *   - It reads the user's OWN objects. It never sends an identifier that was not taken from the
 *     user's own session, except identifiers that provably belong to nobody (a freshly generated
 *     UUID, which is how a well-formed-but-foreign id is tested without touching a real person).
 *   - It never mutates anything. There is no POST, PUT, PATCH or DELETE in this module, and the
 *     driver it is handed has no method that could send one.
 *   - It records the real request and the real response as evidence, and it decides per check
 *     whether the result is a FINDING, a NEGATIVE, or INCONCLUSIVE. A negative is recorded as a
 *     negative; it is never promoted, and an inconclusive check never becomes a finding.
 *
 * The typed shape of a result is what keeps that honest: a `Finding` needs a `leak` — evidence that
 * a response carried data the user was not entitled to — and there is no code path here that sets
 * one without a comparison to prove it.
 */

/** One request, recorded exactly as it went out, so the write-up can show it verbatim. */
export interface HuntRequest {
  method: 'GET'
  url: string
  /** True when the request rides the user's own signed-in session (cookies are the browser's). */
  authenticated: boolean
}

/** One response, recorded as it came back. */
export interface HuntResponse {
  status: number
  contentType: string
  /** First part of the body, verbatim, for the evidence. */
  body: string
  bytes: number
}

export interface HuntEvidence {
  request: HuntRequest
  response: HuntResponse
  /** When it ran, ISO, so the report can date the observation. */
  at: string
  /** Round-trip time, ms. */
  ms: number
}

/**
 * What a check concluded. Three values, and the third is the one that keeps the report honest:
 * a check that could not establish either way is INCONCLUSIVE and is never counted as a finding.
 */
export type HuntVerdict = 'finding' | 'negative' | 'inconclusive'

/** Why an object could not be read. Kept distinct because each needs a different next step. */
export type HuntRefusal =
  | 'out-of-scope'      // the host is not covered by the programme's own rule
  | 'not-authenticated' // no session, so this check proves nothing about authorisation
  | 'no-such-object'    // 404: the id does not exist, so nothing was disclosed
  | 'own-object'        // the identifier came from the user's own session
  | 'attempts-foreign'  // it names an object that is not the user's and is not a proven ghost
  | 'state-changing'    // the shape is a write; this module never sends one

/** Class of bug a check is aimed at, so the write-up can group them the way a triager reads them. */
export type HuntClass = 'authorization' | 'idor' | 'stored-xss' | 'csrf' | 'client-trust' | 'recon'

export interface HuntAction {
  id: string
  /** When the offer stops being claimable, so a stale approval cannot be spent later. */
  expiresAt: string
  /** What this check is, in one line, for narration and the report. */
  title: string
  huntClass: HuntClass
  /** The exact request. It is the same string the driver will send. */
  request: HuntRequest
  /** Why the programme's own rule covers this host. Quoted. */
  scopeRule: string
  /** What the user should expect to see, stated before it runs. */
  expect: string
  /** What the check would prove, in the words of Cantina's own severity table. */
  worthIfProven: string
}

export interface HuntOutcome {
  action: HuntAction
  evidence: HuntEvidence | null
  verdict: HuntVerdict
  /** Plain words: what was seen and why it is that verdict. */
  note: string
  /** Present only for a real finding; the data that proves it. */
  leak: string | null
}

/** A GET-only driver. The absence of any write method is the guarantee, not a convention. */
export interface HuntDriver {
  /**
   * Send exactly this GET with the tab's own session and return the response.
   * Must not follow a redirect that leaves the in-scope hosts, and must not send a body.
   */
  get(url: string): Promise<HuntResponse>
  /** Whether the tab currently shows a signed-in account, read off the page (never a cookie). */
  signedIn(): Promise<{ signedIn: boolean | null; evidence: string }>
}

/** Resolve one URL against the programme's own scope. Injected so the rule is the real one. */
export type ScopeResolver = (url: string) => { allowed: boolean; rule: string | null; reason: string }

export interface HuntDeps {
  driver: HuntDriver
  resolveScope: ScopeResolver
  narrate: (line: string) => void
  now?: () => number
}

/**
 * Refuse anything this module must never send.
 *
 * The driver has no write method, but a URL that points at a mutation endpoint would be a write
 * carried out by a GET-shaped request. Cantina's tRPC surface makes this checkable by name, and the
 * refusal is by pattern rather than by a list of endpoints, so a new endpoint is covered too.
 */
const WRITE_PATH_RE = /\/api\/trpc\/[^?]*\b(?:create|update|delete|remove|reserve|cancel|submit|approve|reject|retry|mark|accept|invite|revoke|set|edit|post|add|attach|upload|withdraw|dispute|reply|comment|publish|close|reopen|transfer|pay)[A-Za-z0-9_]*/i

export function isStateChangingUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return WRITE_PATH_RE.test(u.pathname)
  } catch { return true }
}

/**
 * A UUID that belongs to nobody, so "does a foreign-but-valid identifier disclose anything" can be
 * tested without ever naming a real person's object. Generated fresh per run.
 */
export function ghostId(random: () => string): string {
  return random()
}

/**
 * Decide what a response means for an authorisation check.
 *
 * The rule this encodes, in the order that makes it safe:
 *
 *   - 401/403: the server refused. NEGATIVE. It enforced the boundary.
 *   - 404: the object does not exist. NEGATIVE — nothing was disclosed, and no inference is drawn
 *     about whether an existing foreign object would have been readable.
 *   - 200 with an empty or null payload: NEGATIVE. There was nothing to disclose.
 *   - 200 with a payload that names a DIFFERENT owner than the user: FINDING, with the leak.
 *   - 200 with a payload whose owner is unknown: INCONCLUSIVE. It might be the user's own object.
 *
 * `ownerSeen` and `userAccount` are both read from what the response and the session actually said,
 * never assumed. When either is missing the answer is INCONCLUSIVE rather than a guess.
 */
export function judgeAuthorization(args: {
  status: number
  body: string
  userAccount: string | null
  /** Owner name/handle the body claims, if the body states one. */
  ownerSeen: string | null
  /** True when the identifier in the request came from the user's own session. */
  fromOwnSession: boolean
}): { verdict: HuntVerdict; note: string; leak: string | null } {
  const { status, body, userAccount, ownerSeen, fromOwnSession } = args

  if (status === 401 || status === 403) {
    return { verdict: 'negative', note: `the server refused with HTTP ${status}, so the boundary held`, leak: null }
  }
  if (status === 404) {
    return { verdict: 'negative', note: 'HTTP 404: the object does not exist, so nothing was disclosed', leak: null }
  }
  if (status >= 300 && status < 400) {
    return { verdict: 'inconclusive', note: `HTTP ${status} redirect — a redirect proves nothing about what the endpoint would have returned`, leak: null }
  }
  if (status !== 200) {
    return { verdict: 'inconclusive', note: `HTTP ${status} is neither a refusal nor a disclosure, so this check does not answer the question`, leak: null }
  }

  const empty = !body.trim() || /"?(?:null|\[\]|\{\})"?\s*$/i.test(body.trim()) || body.trim() === '{}'
  if (empty) return { verdict: 'negative', note: 'HTTP 200 with an empty payload — there was nothing to disclose', leak: null }

  if (!userAccount) {
    return { verdict: 'inconclusive', note: 'the response carried data, but the signed-in account could not be read, so ownership cannot be compared', leak: null }
  }
  if (ownerSeen && ownerSeen.toLowerCase() !== userAccount.toLowerCase() && !fromOwnSession) {
    const excerpt = body.slice(0, 400)
    return {
      verdict: 'finding',
      note: `HTTP 200 returned data whose owner is "${ownerSeen}" while the signed-in account is "${userAccount}" — that is another user's object`,
      leak: excerpt,
    }
  }
  if (!ownerSeen) {
    if (fromOwnSession) {
      // The identifier came from the user's own session, so data coming back is the CONTROL working,
      // not a leak. Calling it inconclusive would hide that the endpoint does answer for its owner.
      return { verdict: 'negative', note: 'HTTP 200 returned data for an identifier from your own session — that is the control working, and it proves no leak', leak: null }
    }
    return {
      verdict: 'inconclusive',
      note: 'the response carried data, but it does not state an owner, so it cannot be told apart from your own object',
      leak: null,
    }
  }
  return {
    verdict: 'negative',
    note: `HTTP 200 returning data owned by "${ownerSeen}", which is the signed-in account — the boundary held`,
    leak: null,
  }
}

/** The tRPC envelope Cantina wraps every answer in, unwrapped to what the check needs. */
export function unwrapTrpc(body: string): { ok: boolean; json: unknown; errorCode: string | null; status: number | null } {
  try {
    const parsed = JSON.parse(body)
    const err = parsed?.error?.json
    if (err) {
      return { ok: false, json: null, errorCode: String(err?.data?.code ?? err?.message ?? 'error'), status: Number(err?.data?.httpStatus ?? 0) || null }
    }
    const data = parsed?.result?.data?.json
    if (data !== undefined) return { ok: true, json: data, errorCode: null, status: 200 }
    return { ok: true, json: parsed?.result ?? null, errorCode: null, status: 200 }
  } catch {
    return { ok: false, json: null, errorCode: 'not-json', status: null }
  }
}

/**
 * The read-only recon plan: what an authenticated researcher's own session should be asked.
 *
 * Every entry is a GET on the user's own account. Nothing here names another person. The plan is
 * data rather than calls so the caller can print it, gate it, and record which entries ran.
 */
export interface ReconStep {
  id: string
  title: string
  huntClass: HuntClass
  url: string
  expect: string
}

/** Build the recon plan for the app's own read procedures on the host the tab is actually on. */
export function authenticatedReconPlan(origin: string, opts: { findingsPath?: string } = {}): ReconStep[] {
  const base = String(origin ?? '').replace(/\/+$/, '')
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(base)) return []
  const t = (proc: string, input: Record<string, unknown> = {}) =>
    `${base}/api/trpc/${proc}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`

  return [
    {
      id: 'recon-balance', title: 'my own balance', huntClass: 'recon',
      url: t('getBalance', { pageSize: 1 }),
      expect: 'your own USDC balance entry list — proves the session is live and the account is yours',
    },
    {
      id: 'recon-notifications', title: 'my own notifications', huntClass: 'recon',
      url: t('listNotifications', { pageSize: 5 }),
      expect: 'notifications addressed to your account only',
    },
    {
      id: 'recon-workspaces', title: 'workspaces I am a member of', huntClass: 'authorization',
      url: t('listManagementWorkspaces'),
      expect: 'only workspaces your account belongs to — an empty list if you belong to none',
    },
    {
      id: 'recon-kyc', title: 'my own KYC state', huntClass: 'recon',
      url: t('getKyc'),
      expect: 'your own verification state object',
    },
    {
      id: 'recon-withdrawals', title: 'my own withdrawals', huntClass: 'recon',
      url: t('listWithdrawals'),
      expect: 'withdrawals on your account only, empty if you have none',
    },
  ]
}

/**
 * Build the authorisation checks: read one of the user's OWN objects, then read a ghost id.
 *
 * The two halves are the point. Reading your own object must succeed (that is the control, and
 * without it a 403 on the ghost proves nothing — it might just be a broken endpoint). Reading the
 * ghost must be refused or 404; if it returns data, that is a finding. Neither half names a real
 * other person.
 */
export function authorizationChecks(args: {
  origin: string
  ownFinding: { publicReference: string; workspaceSlug: string; bountySlug: string } | null
  ghost: string
}): { control: ReconStep | null; probe: ReconStep }[] {
  const { origin, ownFinding, ghost } = args
  const base = String(origin ?? '').replace(/\/+$/, '')
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(base) || !ownFinding) return []

  const t = (proc: string, input: Record<string, unknown>) =>
    `${base}/api/trpc/${proc}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`
  const scope = {
    workspaceSlug: ownFinding.workspaceSlug,
    bountySlug: ownFinding.bountySlug,
  }

  return [
    {
      control: {
        id: 'authz-own', title: 'my own finding, by its real public reference', huntClass: 'authorization',
        url: t('getFinding', { ...scope, publicReference: ownFinding.publicReference }),
        expect: 'your own finding comes back — this is the control that proves the endpoint works for you',
      },
      probe: {
        id: 'authz-ghost', title: 'a finding id that belongs to nobody', huntClass: 'idor',
        url: t('getFinding', { ...scope, publicReference: ghost }),
        expect: 'a refusal or a 404. Data here would mean the endpoint returns an object you never owned',
      },
    },
  ]
}

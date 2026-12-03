/**
 * Deterministic chat routes for the work that used to need a page.
 *
 * The agent loop is good at open-ended work and bad at "answer this one question from the
 * record". A scope question, a local file review, a venue read and a market backtest all have
 * exactly one right tool and no planning to do, so they are parsed here and dispatched
 * directly. That is what makes chat the route that acts rather than the route that describes.
 *
 * Everything in this file is pure: text in, a tool call or null out. No Electron, no network,
 * no filesystem. The orchestrator does the dispatch; the tests do the parsing.
 */

export interface RouteCall {
  tool: string
  params: Record<string, unknown>
  /** What the user asked for, in their words, for the reply's first line. */
  intent: string
}

const DOMAIN = /\b((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|ai|dev|app|co|edu|gov|tv|me|us|uk|xyz|sh|so|gg|to|info|biz|cloud|site|tech|online|store|page|link|live|pro|one|run|world|zone|space|website|host|press|digital|agency|solutions|systems|network|tools|services|company|group|team|studio|design|works|media|labs|software|security|systems))\b/i

/**
 * "attach to brave" / "open brave for cantina" / "check the cantina sign-in".
 *
 * The Brave session was reachable only from the Security page's buttons, so a chat instruction
 * couldn't attach or read the sign-in. This maps those sentences to the same three operations.
 */
export function parseBraveCommand(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 200) return null
  const lower = t.toLowerCase()
  if (!/\bbrave\b/.test(lower)) return null
  // Keep it to the Cantina session: "open brave and google something" is browsing, not this.
  if (/\b(sign(ed)? in|signed-in|check.*(sign|login)|am i signed)\b/.test(lower) && /\bcantina\b/.test(lower)) {
    return { tool: 'brave.checkSignedIn', params: {}, intent: 'Checking the Cantina sign-in on the page Goga’s Brave tab is on' }
  }
  if (/\b(attach|connect)\b/.test(lower) && /\b(brave|cantina)\b/.test(lower)) {
    return { tool: 'brave.attach', params: {}, intent: 'Attaching to the Brave Goga uses for Cantina' }
  }
  if (/\b(open|start)\b/.test(lower) && /\bbrave\b/.test(lower) && /\bcantina\b/.test(lower)) {
    return { tool: 'brave.attach', params: {}, intent: 'Attaching to the Brave Goga uses for Cantina' }
  }
  return null
}

/**
 * "what is in your security store" / "what programs have you imported" / "how many programs are
 * in your store" / "list your imported bug bounty programs".
 *
 * This has to go to a tool that reads the store. A live chat answer invented two program names
 * for it ("wstg-v4.2", "owasp-api-security-top-10") that the store has never held — the store
 * holds five programmes with real asset counts, and 98 audit entries.
 */
/**
 * "do a bounty for me in my open cantina tab" / "work the Cantina bug bounty in my Brave tab".
 *
 * This is the co-pilot run: attach to the tab he already has, narrate, and stop for approval. It
 * is separate from `parseBraveCommand` because it is a whole procedure rather than one button.
 */
/**
 * "hunt in my signed-in cantina account" / "check my cantina account for IDOR".
 *
 * This is the AUTHENTICATED hunt — a different procedure from the co-pilot reflection run above. It
 * is checked BEFORE `parseCoPilotBountyCommand` because the words overlap ("do a bounty…"), and the
 * thing that separates them is that this one says what it wants read: his own account, his session,
 * the signed-in app. A message that only says "bounty" still goes to the co-pilot run.
 */
export function parseAuthenticatedHuntCommand(text: string): { intent: string } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 400) return null
  const lower = t.toLowerCase()
  if (!/\bcantina\b/.test(lower)) return null
  if (/\b(approve|deny|decline|drop it)\b/.test(lower)) return null

  // It has to name a signed-in / own-account surface. This is what makes it the authenticated hunt.
  const ownAccount = /\b(my|mine|signed[- ]?in|logged[- ]?in|authenticated|account|session|profile|workspace|dashboard|drafts?|submissions?)\b/.test(lower)
  const huntWords = /\b(hunt|check|test|probe|look|audit|enumerate|recon|reconnaissance|idor|auth[sz]|authori[sz]ation|access control|xss|csrf)\b/.test(lower)
  if (!ownAccount || !huntWords) return null
  // Keep it about the browser session, not about a report or a write.
  const aboutReport = /\b(write|draft|send|submit)\b[^.!?\n]{0,20}\b(report|finding|submission)\b/.test(lower)
  if (aboutReport) return null
  return { intent: 'Hunting inside your signed-in Cantina session, read-only' }
}

/**
 * "write up my Cantina hunt" / "make the report from what ran".
 *
 * Distinct from an approval: it never sends anything. It builds the write-up from the checks that
 * actually ran, and it refuses when none did rather than producing an empty document that looks
 * like a clean result.
 */
export function parseHuntWriteUpCommand(text: string): { intent: string } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 300) return null
  const lower = t.toLowerCase()
  if (/\b(approve|deny|decline)\b/.test(lower)) return null
  const asks = /\b(write\s*up|writeup|report|summary)\b/.test(lower)
  const about = /\bcantina\b|\bhunt\b/.test(lower)
  return asks && about ? { intent: 'Writing up the authenticated hunt from what actually ran' } : null
}

/**
 * "do a bounty on hackerone" / "work the indrive programme on hacker one" / "run one against
 * coinbase" — a HackerOne programme run.
 *
 * Separate from the Cantina routes above because the platform is named, and separate from the
 * co-pilot run because there may be no tab at all: a HackerOne programme is worked from its STORED
 * record, so the plan can be built whether or not a tab exists. Still a read-only run that stops at
 * an approval ask — nothing here submits or signs in.
 */
export function parseHackerOneHuntCommand(text: string): { programme: string | null; intent: string } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 400) return null
  const lower = t.toLowerCase()
  if (!/\b(hacker ?one|h1)\b/.test(lower)) return null
  if (/\b(approve|deny|decline|drop it)\b/.test(lower)) return null
  // A question about the platform is not a run.
  if (/^\s*(what|who|where|when|why|how)\b/.test(lower) && /\?$/.test(lower)) return null
  const runWords = /\b(do|work|run|hunt|try|test|check|probe|attempt|audit)\b/.test(lower)
    || /\b(bounty|bounties|programme|program|scope|assets?)\b/.test(lower)
  if (!runWords) return null

  // A named programme in the sentence, when one is there. The orchestrator resolves it against the
  // store and refuses rather than guessing when it names nothing the store holds.
  const named = /\b(indrive|in-?drive|doordash|door dash|coupang|coupang[ _-]?tw|coinbase)\b/i.exec(t)
  return {
    programme: named ? named[0] : null,
    intent: named ? `Working ${named[0]} on HackerOne from the stored programme` : 'Working a HackerOne programme from the stored programme',
  }
}

export function parseCoPilotBountyCommand(text: string): { intent: string } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 400) return null
  const lower = t.toLowerCase()
  if (!/\bcantina\b/.test(lower)) return null
  if (/\b(approve|deny|decline|drop it)\b/.test(lower)) return null
  const bountyWork = /\b(do|work|run|hunt|find|get|take|try)\b[^.!?\n]{0,40}\b(bounty|bounties|bug)\b/.test(lower)
    || /\b(bounty|bug)\b[^.!?\n]{0,30}\bfor me\b/.test(lower)
  if (!bountyWork) return null
  // It has to be the tab he already has open, or at least his own Brave rather than a fresh window.
  const hisTab = /\b(open|existing|already)\b[^.!?\n]{0,20}\btab\b/.test(lower)
    || /\bmy (brave|tab|browser)\b/.test(lower)
    || /\bbrave tab\b/.test(lower)
  if (!hisTab) return null
  return { intent: 'Working a Cantina bounty in the tab you already have open' }
}

/**
 * "approve bounty-1a2b3c4d5e6f" / "approve it" after a composed action.
 *
 * The id is what binds the words to one exact action. A bare "approve" only counts when the caller
 * knows which action is waiting and passes its id in, so an approval cannot drift onto a different
 * action than the one the user was shown.
 */
export function parseBountyApproval(text: string, pendingId?: string | null): { id: string; approved: boolean } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 200) return null
  const idMatch = /\b((?:bounty|hunt|hog)-[a-z0-9]{6,})\b/i.exec(t)
  const id = idMatch ? idMatch[1] : (pendingId ?? null)
  if (!id) return null

  // What is left once the id is taken out has to BE the answer, not merely contain it. That is
  // what stops "yes that reminds me, do it tomorrow" from approving anything.
  const rest = (idMatch ? t.replace(idMatch[0], ' ') : t)
    .toLowerCase()
    .replace(/[.!,\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!rest) return null

  const YES = /^(?:yes|yep|ok|okay|approve|approved|approve it|go ahead|do it|run it|send it|yes,? (?:approve|go ahead|do it|run it))$/
  const NO = /^(?:no|deny|deny it|denied|decline|decline it|declined|drop it|discard|discard it|cancel|cancel it|stop)$/
  // A mixed "yes but no" is not a decision: it is left for him to say plainly.
  if (/\byes\b/.test(rest) && /\bno\b/.test(rest)) return null
  if (NO.test(rest)) return { id, approved: false }
  if (YES.test(rest)) return { id, approved: true }
  return null
}

/**
 * "work grant: 9dbac0d6d1ba3460" / "use grant 9dbac0d6d1ba3460".
 *
 * A grant id is a real thing in this codebase: `issueGrant` in `security/store.ts` mints a
 * single-use, five-minute approval for ONE exact target and method, and `consumeGrant` is
 * the only way it may be spent. So a message that names one is not a research request — it
 * is the user handing Goga an approval that already exists, and the work is to find which
 * target it was issued for and use it there, once.
 *
 * `pendingGrants` is the list of approvals that are still live, so the target comes from the
 * grant itself rather than from anything the sentence says. A grant id that is not live is
 * answered as such: expired, already spent, or never issued here.
 */
export function parseGrantCommand(text: string, live: { id: string; target: string; method: string }[] = []): {
  grantId: string
  /** The target and method the live grant was issued for, when it is one of them. */
  live: { target: string; method: string } | null
  intent: string
} | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 300) return null
  const m = t.match(/\bgrant\s*[:#]?\s*([a-z0-9][a-z0-9_-]{5,})/i) || t.match(/\b((?:grant)-[a-z0-9]{6,})\b/i)
  if (!m) return null
  const grantId = m[1]
  // A question about grants is a question, not an instruction to spend one.
  if (/^\s*(what|which|how|why|where)\b/i.test(t) && /\?\s*$/.test(t)) return null
  const found = live.find(g => g.id === grantId)
  if (!found) {
    return {
      grantId, live: null,
      intent: `The approval id ${grantId} is not one I am holding: it was never issued here, has expired (an approval lasts five minutes), or has already been used. Nothing was sent. `
        + 'Approve a fresh request and I will use that approval once, on the exact target it names.',
    }
  }
  return {
    grantId, live: { target: found.target, method: found.method },
    intent: `Using your approval ${grantId} for one ${found.method} to ${found.target} — that exact request, once.`,
  }
}

export function parseStoreQuestion(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 300) return null
  const lower = t.toLowerCase()
  // A general security-knowledge question is about the world, not about what is stored here.
  if (/^\s*(what|which|explain|describe|tell me about)\s+(is|are)?\s*(the\s+)?(owasp|wstg|top 10|xss|csrf|ssrf|sql|idor|a )/i.test(t)) return null
  // It has to be about Goga's own stored records: "your store", "programs you imported",
  // "what you have saved", "your audit log", "your findings".
  const own = /\b(your|you've|you have|have you|did you|you hold)\b/i.test(lower)
  const subject = /\b(store|imported|programs?|security data|audit|findings?|saved)\b/i.test(lower)
  if (!own || !subject) return null
  // "import programs for me" is an action; a store question asks what is already there.
  if (/^\s*(import|add|load|open|check|scan|test)\b/i.test(t)) return null
  return { tool: 'security.storeSummary', params: {}, intent: 'What the security store holds on this machine' }
}

/**
 * "is status.coinbase.com in scope for coinbase" / "check api.example.com against the scope"
 * / "is that in scope?" (with a target named earlier — the caller supplies it).
 *
 * Returns the target and, when the sentence names one, the program to check it against.
 */
export function parseScopeQuestion(text: string, fallbackTarget?: string): { target: string; program: string | null } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 400) return null

  // The question has to be about scope. "in scope", "out of scope", "covered by the program",
  // "allowed to test" — the words a person actually uses.
  const asksScope = /\b(in|out of|within|outside)\s+(the\s+)?scope\b|\bscope\s+(check|for|cover)|\b(is|are|was)\b[^?]{0,60}\b(in scope|covered|allowed to test|fair game|ok to test|okay to test)\b|\bcheck\b[^?]{0,40}\bagainst\b[^?]{0,20}\bscope\b|\bcan i test\b|\bam i allowed to test\b/i.test(t)
  if (!asksScope) return null

  // A URL wins over a bare host.
  const url = t.match(/https?:\/\/[^\s"'<>),]+/i)
  const host = url ? safeHost(url[0]) : (t.match(DOMAIN)?.[1] ?? null)
  const target = host ?? fallbackTarget ?? null
  if (!target) return null

  // "for coinbase", "against the coinbase program", "on hackerone's coinbase program".
  // The last such phrase wins, so "is status.coinbase.com in scope for coinbase" reads
  // "coinbase" as the program even though the host happens to contain the same word.
  const phrases = [...t.matchAll(/\b(?:for|against|under)\s+(?:the\s+)?([a-z0-9][a-z0-9-]{1,40})\b(?:'s)?\s*(?:program|bounty|scope)?/gi)]
  const candidate = phrases.length ? phrases[phrases.length - 1][1] : null
  // A word that is a filler, a hostname or the whole target is not a program name.
  const notProgram = /^(scope|program|bounty|it|that|this|them|me|us|my|the|a|an|yes|no|testing|now)$/i
  const named = candidate
    && !notProgram.test(candidate)
    && !/\./.test(candidate)
    && candidate.toLowerCase() !== target.toLowerCase()
    ? candidate.toLowerCase()
    : null

  return { target, program: named }
}

function safeHost(url: string): string | null {
  try { return new URL(url).hostname } catch { return null }
}

/**
 * "review wp-includes/class-wp-http.php in the local WordPress copy"
 * / "review C:\src\wordpress\wp-includes\class-wp-http.php"
 * / "look at wp-login.php in my local copy".
 *
 * The root is either given in the sentence or supplied by the caller from the remembered
 * local copy. A relative path with no root anywhere is not a route — the reply asks for the
 * folder rather than guessing one.
 */
/**
 * True when the message asks for a local code review and names a source file, whether or not
 * a folder is known. Used to answer "which folder?" instead of falling through to the planner.
 */
export function looksLikeLocalReview(text: string): boolean {
  const t = String(text ?? '').trim()
  if (!t || t.length > 600) return false
  if (!/\b(review|audit|look at|check|read|go over|examine|inspect|scan)\b/i.test(t)) return false
  return /[A-Za-z0-9_.\-\\/:]+\.(?:php|js|mjs|cjs|ts|tsx|jsx|py|rb|go|java|cs|c|h|cpp|hpp|rs|kt|swift|sql|sh|ps1|yml|yaml|json|xml|html|vue|svelte)\b/i.test(t)
}

export function parseLocalReview(text: string, rememberedRoot?: string | null): { root: string; path: string } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 600) return null
  if (!/\b(review|audit|look at|check|read|go over|examine|inspect|scan)\b/i.test(t)) return null
  // A file has to be named, with an extension that is source code.
  const file = t.match(/([A-Za-z0-9_.\-\\/:]+\.(?:php|js|mjs|cjs|ts|tsx|jsx|py|rb|go|java|cs|c|h|cpp|hpp|rs|kt|swift|sql|sh|ps1|yml|yaml|json|xml|html|vue|svelte))\b/i)
  if (!file) return null
  const named = file[1].replace(/^[\\/]+/, '')

  // A full Windows or POSIX path in the sentence: split it into root and relative path.
  const absolute = named.match(/^([A-Za-z]:[\\/].*[\\/])([^\\/]+)$/) ?? named.match(/^(\/.*\/)([^/]+)$/)
  if (absolute) return { root: absolute[1].replace(/[\\/]+$/, ''), path: absolute[2] }

  // A relative path: the root has to come from somewhere real.
  if (!rememberedRoot) return null
  return { root: rememberedRoot, path: named.replace(/\\/g, '/') }
}

/**
 * "read the ai-trader feed" / "what did the ai-trader agents call" / "ai-trader journal".
 *
 * A read of the platform and its comparison journal, and nothing else. The words "buy", "copy" or
 * "trade it" are deliberately not part of a route: a message that asks to act on a platform signal
 * goes to the ordinary planner, where the order doors refuse it by provenance.
 */
export function parseAiTraderCommand(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 300) return null
  const lower = t.toLowerCase()
  if (!/\b(ai[\s-]?trader|ai4trade)\b/.test(lower)) return null
  if (/\b(journal|record|scorecard|track record|how (are|is) (they|the agents))\b/.test(lower)) {
    return { tool: 'aitrader.journal', params: {}, intent: 'The AI-Trader comparison journal' }
  }
  if (/\b(check|update|measure|what happened)\b/.test(lower)) {
    return { tool: 'aitrader.check', params: {}, intent: 'Check what happened to the pending AI-Trader signals' }
  }
  if (/\b(read|fetch|show|latest|feed|signals?|agents?|calls?|what('?s| is) on)\b/.test(lower)) {
    return { tool: 'aitrader.read', params: {}, intent: 'Read the AI-Trader public signal feed' }
  }
  return null
}

/**
 * "how is my pivex account doing" / "read my alpaca paper account" / "what are my practice
 * stats" / "show my practice trades" / "stop trading on pivex".
 *
 * The Practice page was entirely button-only: nothing in the tool registry could read a venue.
 */
export function parseVenueCommand(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 300) return null
  const lower = t.toLowerCase()
  const venue = /\bpivex\b/.test(lower) ? 'pivex'
    : /\b(alpaca|paper)\b/.test(lower) ? 'alpaca-paper'
    : null
  if (!venue) return null

  if (/\b(halt|stop trading|kill|pause)\b/.test(lower)) {
    return { tool: 'venue.halt', params: { venue, halted: true, reason: t.slice(0, 200) }, intent: `Halt ${venue}` }
  }
  if (/\b(resume|unhalt|clear the halt|start trading again)\b/.test(lower)) {
    return { tool: 'venue.halt', params: { venue, halted: false, reason: t.slice(0, 200) }, intent: `Clear the halt on ${venue}` }
  }
  if (/\b(stats|statistics|win rate|expectancy|how am i doing|performance|results)\b/.test(lower)) {
    return { tool: 'venue.stats', params: { venue }, intent: `Practice statistics for ${venue}` }
  }
  if (/\b(trades|journal|history|closed)\b/.test(lower)) {
    return { tool: 'venue.trades', params: { venue }, intent: `Practice trades on ${venue}` }
  }
  if (/\b(study|learn|curriculum|what should i practise|what to practise)\b/.test(lower)) {
    return { tool: 'venue.studyBase', params: {}, intent: 'The practice study base' }
  }
  if (/\b(account|balance|equity|positions?|holdings?|how is|how's|doing|read|show|check)\b/.test(lower)) {
    return { tool: 'venue.read', params: { venue }, intent: `Read the ${venue} account` }
  }
  return null
}

/**
 * "backtest my watchlist" / "what's in my markets data" / "import this CSV for AAPL".
 * The Markets page had no tool at all; only a `/markets` slash command reached its report.
 */
export function parseMarketsCommand(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 400) return null
  const lower = t.toLowerCase()
  if (!/\b(markets?|watchlist|dataset|historical data|csv)\b/.test(lower)) return null
  // "how do markets work" is a question about markets, not a request to read local data.
  if (/^\s*(how|what|why|when|where|who|which|does|do|is|are|can|could|should|would|explain|tell me)\b/i.test(t)
    && !/\b(my|i|mine|have|imported|backtest|run|show|read|check)\b/i.test(lower)) return null
  if (/\b(backtest|run the backtest|test the strategy)\b/.test(lower)) {
    return { tool: 'markets.backtest', params: {}, intent: 'Run the markets backtest' }
  }
  if (/\b(import|add|load)\b/.test(lower) && /\bcsv\b/.test(lower)) {
    return { tool: 'markets.import', params: {}, intent: 'Import market data' }
  }
  return { tool: 'markets.state', params: {}, intent: 'The markets data on this machine' }
}

/**
 * "draft an email to sam@example.com about the invoice" / "write a bluesky post about the
 * release" / "prepare a shopify listing for the print".
 *
 * The Business page could prepare these; chat could only read. Preparing sends nothing — the
 * user still approves the exact action on the page — so this is safe to reach from chat.
 */
export function parseBusinessPrepare(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 2000) return null
  const lower = t.toLowerCase()

  const mail = t.match(/\b(?:draft|prepare|write|compose)\s+(?:an?\s+)?(?:e-?mail|mail|message)\s+to\s+([^\s,;]+@[^\s,;]+)/i)
  if (mail) {
    const subject = t.match(/\b(?:about|re:|regarding|subject:?)\s+(.{3,120}?)(?:\.|$)/i)?.[1]?.trim() ?? ''
    return {
      tool: 'business.prepareMail',
      params: { to: mail[1], subject, body: t },
      intent: `Draft an email to ${mail[1]}`,
    }
  }

  const post = /\b(?:draft|prepare|write|compose)\s+(?:a\s+)?(bluesky|mastodon)\s+post\b/i.exec(t)
  if (post) {
    return {
      tool: 'business.preparePost',
      params: { platform: post[1].toLowerCase(), text: t, about: t },
      intent: `Draft a ${post[1]} post`,
    }
  }

  if (/\b(?:draft|prepare|create)\s+(?:a\s+)?(?:shopify|printful|storefront)?\s*listing\b/i.test(t)) {
    return { tool: 'business.prepareListing', params: { fromText: t }, intent: 'Draft a storefront listing' }
  }
  return null
}

/**
 * "check my apps" / "is my site up" — the monitoring half of the Business page, which was
 * button-only. `business.monitor` reads the last checks; this runs a fresh one.
 */
export function parseMonitorCommand(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 200) return null
  if (!/\b(check|probe|ping|is)\b/i.test(t)) return null
  if (!/\b(apps?|sites?|uptime|monitor\w*|is (it|my site|my app) (up|down|live))\b/i.test(t)) return null
  return { tool: 'business.checkApps', params: {}, intent: 'Check the monitored apps' }
}

/**
 * "install that improvement" / "discard the change" after a self-improvement run.
 * `evolution.start` existed; installing what it produced did not.
 */
export function parseEvolutionDecision(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 120) return null
  if (/^\s*(install|apply|keep|accept)\s+(it|that|the (change|improvement|patch|run))\s*[.!]?\s*$/i.test(t)) {
    return { tool: 'evolution.install', params: {}, intent: 'Install the self-improvement run' }
  }
  if (/^\s*(discard|reject|throw away|drop|revert)\s+(it|that|the (change|improvement|patch|run))\s*[.!]?\s*$/i.test(t)) {
    return { tool: 'evolution.discard', params: {}, intent: 'Discard the self-improvement run' }
  }
  return null
}

/**
 * "work on your own code: the browser retries a failing page" — the Developer page's job,
 * which had no tool. `developer.start` runs Codex against Goga's own source.
 */
export function parseDeveloperCommand(text: string): RouteCall | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 2000) return null
  const m = t.match(/^\s*(?:developer mode[:,]?\s*|work on your own code[:,]?\s*|improve your own code[:,]?\s*)(.{10,})$/i)
  if (!m) return null
  const mode = /\b(implement|build|fix it|make the change|write the fix)\b/i.test(m[1]) ? 'build' : 'plan'
  return { tool: 'developer.start', params: { task: m[1].trim(), mode }, intent: 'Start a developer run on Goga’s own source' }
}

/**
 * "use C:\src\wordpress as my local copy" — remembers the folder a review runs against, so
 * "review wp-includes/class-wp-http.php" does not have to repeat it every time.
 */
export function parseLocalRootCommand(text: string): { root: string } | null {
  const t = String(text ?? '').trim()
  if (!t || t.length > 500) return null
  if (!/\b(local copy|local target|source tree|codebase|checkout|wordpress copy)\b/i.test(t)) return null
  const p = t.match(/([A-Za-z]:[\\/][^\s"'<>]+|\/[^\s"'<>]+)/)
  if (!p) return null
  const path = p[1].replace(/[.,;:]+$/, '').replace(/[\\/]+$/, '')
  // A source file is not a folder. "review wp-includes/class-wp-http.php in the local copy"
  // names a file to review, not a root to remember.
  if (/\.(php|js|mjs|cjs|ts|tsx|jsx|py|rb|go|java|cs|c|h|cpp|hpp|rs|kt|swift|sql|sh|ps1|json|xml|html|vue|svelte)$/i.test(path)) return null
  // A remembered root is a real absolute path with more than one segment.
  if (!/^[A-Za-z]:[\\/]/.test(path) && !/^\/[^/]+\//.test(path)) return null
  return { root: path }
}

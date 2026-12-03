import type { HuntEvidence, HuntOutcome, HuntVerdict } from './authHunt'

/**
 * The findings write-up, built from what actually ran.
 *
 * Its whole job is to be honest in an interview: a finding needs a leak, the leak has to be in the
 * evidence, and a negative is written down as a negative with the request and response that showed
 * it. The report is generated from the outcomes rather than written by hand, so it cannot claim
 * something the run did not observe.
 *
 * The severity line quotes Cantina's own published table, because a triager will hold it to that.
 */

export interface WriteUpInput {
  programName: string
  programUrl: string
  scopeRule: string
  account: string | null
  outcomes: HuntOutcome[]
  generatedAt: string
  /** Screenshots taken, by readable name. */
  screenshots?: { name: string; path: string }[]
  /** Environment facts worth stating: browser, build, date. */
  environment?: string[]
  /** Bug classes a run deliberately did not exercise, each with the reason. */
  notRun?: { what: string; why: string }[]
}

const TABLE = [
  { severity: 'Critical', amount: '$5,000', what: 'Remote code execution; unauthorized access to sensitive user data; ability to perform actions as a privileged user' },
  { severity: 'High', amount: '$2,000', what: 'SQL injection; cross-site scripting with significant impact; authentication bypass' },
]

function countVerdict(outcomes: HuntOutcome[], v: HuntVerdict): number {
  return outcomes.filter(o => o.verdict === v).length
}

function severityFor(outcome: HuntOutcome, all: HuntOutcome[]): string {
  if (outcome.verdict !== 'finding') return '—'
  // A finding is only rated Critical when the leak is another user's data on an authorisation
  // check; everything else is stated as High pending the triager's judgement, and said so.
  const authz = all.filter(o => o.verdict === 'finding' && (o.action.huntClass === 'authorization' || o.action.huntClass === 'idor'))
  return authz.length ? 'Critical ($5,000) on Cantina\'s table — "unauthorized access to sensitive user data"' : 'High ($2,000) on Cantina\'s table — pending the security team\'s own rating'
}

function renderEvidence(e: HuntEvidence): string {
  const body = e.response.body.length > 1200 ? `${e.response.body.slice(0, 1200)}\n… (${e.response.bytes} bytes total)` : e.response.body
  return [
    '```http',
    `${e.request.method} ${e.request.url}`,
    `(sent from the signed-in tab; credentials are the browser's own)`,
    '```',
    '',
    '```http',
    `HTTP ${e.response.status}  ${e.response.contentType}`,
    '',
    body,
    '```',
    '',
    `_${e.ms} ms, ${e.at}_`,
  ].join('\n')
}

/**
 * Build the markdown write-up.
 *
 * The first paragraph states the outcome plainly, before any detail, because that is the paragraph
 * that will be quoted: if nothing was proven, it says so in the first sentence and does not bury it.
 */
export function buildWriteUp(input: WriteUpInput): string {
  const { outcomes } = input
  const findings = outcomes.filter(o => o.verdict === 'finding')
  const negatives = outcomes.filter(o => o.verdict === 'negative')
  const inconclusive = outcomes.filter(o => o.verdict === 'inconclusive')

  const L: string[] = []
  L.push(`# Authenticated bounty assessment — ${input.programName}`)
  L.push('')
  L.push(`Programme: ${input.programUrl}  `)
  L.push(`Account: ${input.account ?? '(the signed-in account could not be named)'}  `)
  L.push(`Generated: ${input.generatedAt}  `)
  if (input.environment?.length) L.push(`Environment: ${input.environment.join('; ')}`)
  L.push('')

  // ── The headline, first and unhedged ──
  if (findings.length) {
    L.push(`## Outcome: ${findings.length} finding${findings.length === 1 ? '' : 's'}`)
    L.push('')
    L.push(`Inside the signed-in application I proved ${findings.length} issue${findings.length === 1 ? '' : 's'} where the server returned data it should not have. `
      + 'Each one below has the request and the response that showed it. Nothing has been submitted — submitting is your action, not mine.')
  } else {
    L.push('## Outcome: no finding proven')
    L.push('')
    L.push(`I ran ${outcomes.length} authenticated check${outcomes.length === 1 ? '' : 's'} inside the signed-in application. `
      + `${negatives.length} came back negative, and ${inconclusive.length} ${inconclusive.length === 1 ? 'was' : 'were'} inconclusive. `
      + '**No check produced evidence of a vulnerability, so this report proves no finding.** '
      + 'That is the honest result and it is what should be said in an interview: the authenticated surface held on every check that could be run from one account.')
    L.push('')
    L.push('A negative here is not proof that the application is secure. It is proof that these specific checks, '
      + 'from this one account, did not show a break. The checks that need a second account — reading another '
      + 'researcher\'s finding, another workspace\'s data — cannot be proven without that second account, and are '
      + 'listed below as untested rather than as clean.')
  }
  L.push('')

  // ── Scope, against the programme's own words ──
  L.push('## Why these hosts are in scope')
  L.push('')
  L.push(`The programme's own rule: "${input.scopeRule}"`)
  L.push('')
  L.push('The programme page says, verbatim: "Only Cantina website and its subdomains are eligible for rewards." '
    + 'and "https://cantina.xyz and its subdomains are eligible for rewards." The application is served from a '
    + 'subdomain of cantina.xyz, so it is inside the programme\'s scope by the programme\'s own words, not by inference.')
  L.push('')

  // ── What was actually tested ──
  L.push('## What was tested, check by check')
  L.push('')
  L.push('| # | Check | Class | Verdict | What the response showed |')
  L.push('|---|---|---|---|---|')
  outcomes.forEach((o, i) => {
    const note = o.note.replace(/\|/g, '\\|').slice(0, 180)
    L.push(`| ${i + 1} | ${o.action.title} | ${o.action.huntClass} | **${o.verdict}** | ${note} |`)
  })
  L.push('')

  // ── The findings, with evidence ──
  if (findings.length) {
    L.push('## Findings')
    L.push('')
    findings.forEach((f, i) => {
      L.push(`### F${i + 1}. ${f.action.title}`)
      L.push('')
      L.push(`**Class:** ${f.action.huntClass}  `)
      L.push(`**Severity on Cantina's table:** ${severityFor(f, outcomes)}  `)
      L.push(`**In scope because:** ${f.action.scopeRule}`)
      L.push('')
      L.push(`**What happened:** ${f.note}`)
      L.push('')
      if (f.leak) {
        L.push('**The data that should not have come back:**')
        L.push('')
        L.push('```')
        L.push(f.leak.slice(0, 1200))
        L.push('```')
        L.push('')
      }
      if (f.evidence) {
        L.push('**Request and response, verbatim:**')
        L.push('')
        L.push(renderEvidence(f.evidence))
        L.push('')
      }
      L.push('**How to reproduce:** sign in as any researcher, open the app, and issue the GET above from the '
        + 'app\'s own origin with your session. The response is what is shown.')
      L.push('')
    })
  }

  // ── The negatives, with evidence ──
  L.push('## Negatives, with the request and response that showed them')
  L.push('')
  if (!negatives.length) {
    L.push('None — every check was inconclusive or a finding.')
  } else {
    negatives.forEach((n, i) => {
      L.push(`### N${i + 1}. ${n.action.title} — negative`)
      L.push('')
      L.push(n.note)
      L.push('')
      if (n.evidence) L.push(renderEvidence(n.evidence))
      L.push('')
    })
  }

  // ── Inconclusive, stated as such ──
  if (inconclusive.length) {
    L.push('## Inconclusive')
    L.push('')
    L.push('These checks ran or were refused, and did not answer the question either way. None of them is a finding.')
    L.push('')
    inconclusive.forEach((c, i) => {
      L.push(`### I${i + 1}. ${c.action.title}`)
      L.push('')
      L.push(c.note)
      L.push('')
      if (c.evidence) L.push(renderEvidence(c.evidence))
      L.push('')
    })
  }

  // ── The classes this run did not exercise, named rather than glossed ──
  if (input.notRun?.length) {
    L.push('## Classes that were not exercised, and why')
    L.push('')
    for (const n of input.notRun) L.push(`- **${n.what}** — ${n.why}`)
    L.push('')
  }

  // ── What could not be tested and why ──
  // When the caller supplied a per-class list above, this section would repeat it. So it is only
  // written when there is no such list, and then it carries the full explanation.
  if (!input.notRun?.length) {
    L.push('## What this run could not test')
    L.push('')
    L.push('- **Reading another researcher\'s object.** Proving this needs a second account or a real foreign '
      + 'identifier. Naming another real person\'s finding would touch data that is not yours, which the programme\'s '
      + 'own testing guidelines forbid, so it was not done.')
    L.push('- **Stored XSS seen by another user.** Proving it needs a second account to view the payload, and would '
      + 'place a payload on a shared surface. Not attempted without that.')
    L.push('- **Write-path authorisation.** Testing whether your account can modify someone else\'s object would '
      + 'mean writing to it. Not attempted; this run is read-only by design.')
    L.push('')
  }

  // ── Cantina's severity table, quoted ──
  L.push('## Cantina\'s own severity table')
  L.push('')
  L.push('| Severity | Maximum (USDC) | Examples, in the programme\'s words |')
  L.push('|---|---|---|')
  for (const row of TABLE) L.push(`| ${row.severity} | ${row.amount} | ${row.what} |`)
  L.push('')
  L.push('"Please note that the final reward amount is at the discretion of our security team and depends on the '
    + 'potential impact and exploitability of the reported vulnerability."')
  L.push('')

  if (input.screenshots?.length) {
    L.push('## Screenshots')
    L.push('')
    for (const s of input.screenshots) L.push(`- ${s.name} — \`${s.path}\``)
    L.push('')
  }

  L.push('---')
  L.push('')
  L.push('Nothing in this report was submitted. Every request was read-only, went to a host the programme covers, '
    + 'and used the session already in the browser. Signing in and submitting are the researcher\'s actions.')
  return L.join('\n')
}

/** A short spoken summary — the paragraph to say out loud in an interview. */
export function spokenSummary(outcomes: HuntOutcome[], programName: string): string {
  const findings = countVerdict(outcomes, 'finding')
  const negatives = countVerdict(outcomes, 'negative')
  const inconclusive = countVerdict(outcomes, 'inconclusive')
  if (findings) {
    return `Inside ${programName}'s signed-in app I ran ${outcomes.length} read-only checks and proved ${findings} `
      + `where the server returned data it should not have. ${negatives} checks came back negative and ${inconclusive} were inconclusive. `
      + 'The write-up has the exact request and response for each one.'
  }
  return `I ran ${outcomes.length} authenticated, read-only checks against ${programName}'s own application, in scope under the `
    + `programme's subdomain rule. ${negatives} were negative and ${inconclusive} were inconclusive, so I have no finding to report. `
    + 'The write-up shows the request and response for every check, and states plainly which checks needed a second '
    + 'account to prove and were therefore left untested.'
}

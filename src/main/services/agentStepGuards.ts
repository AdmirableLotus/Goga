/**
 * Guards for one planning step of a chat turn (pure, no Electron, no model).
 *
 * Four failures were seen in Goga's own chat, and each one is a small decision that can be
 * taken without a model, a browser or a filesystem:
 *
 *   1. The model invented a tool name (`text`), so the turn died with nothing delivered.
 *      → name the real tools closest to the invented one and let the model correct itself,
 *        a bounded number of times.
 *   2. The model answered with an acknowledgement ("On it, My Lady.") and no step at all,
 *      so the turn ended with no result.
 *      → recognise a step that is neither a tool call nor a substantive answer, and ask for
 *        an action instead of ending the turn.
 *   3. The same lookup ran again and again (web.search four times) and the reply was a list
 *      of links instead of the work asked for.
 *      → trip on the same tool with the same arguments, and on the same tool with nothing
 *        else in between, naming what the run was trying to do.
 *   4. Two approval prompts appeared for one intended action.
 *      → bind an approval to one action, suppress a second prompt for that action, and
 *        supersede an older prompt when the action changes.
 *
 * Everything here is a pure function or a small class with no I/O, so the loop's behaviour
 * is testable without a model or a desktop.
 */

// ── 1. An invented tool name ──────────────────────────────────────────────────

/** How many corrective replans a turn may take after an unknown tool name. */
export const MAX_TOOL_NAME_RETRIES = 2

/** Plain Levenshtein distance — short strings only, so the naive version is fine. */
export function editDistance(a: string, b: string): number {
  const s = String(a ?? '').toLowerCase()
  const t = String(b ?? '').toLowerCase()
  if (s === t) return 0
  if (!s.length) return t.length
  if (!t.length) return s.length
  let prev = new Array<number>(t.length + 1)
  let cur = new Array<number>(t.length + 1)
  for (let j = 0; j <= t.length; j++) prev[j] = j
  for (let i = 1; i <= s.length; i++) {
    cur[0] = i
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    const swap = prev; prev = cur; cur = swap
  }
  return prev[t.length]
}

/**
 * The registered tool names nearest an invented one.
 *
 * A name that matches the tail of a real name is ranked first ("search" → web.search,
 * selfwork.search), because the model usually drops the family prefix. Otherwise distance
 * decides. The list is always short: it is fed back into a prompt.
 */
export function closestToolNames(invented: string, valid: string[], max = 5): string[] {
  const name = String(invented ?? '').trim().toLowerCase()
  if (!name || !valid.length) return []
  const scored = valid.map(candidate => {
    const c = candidate.toLowerCase()
    const tail = c.slice(c.lastIndexOf('.') + 1)
    const tailHit = tail === name || c.endsWith(`.${name}`) ? 0 : null
    const prefixHit = c.startsWith(`${name}.`) ? 1 : null
    const distance = editDistance(name, c)
    const byTail = editDistance(name, tail)
    const score = tailHit ?? prefixHit ?? Math.min(distance, byTail + 2)
    return { candidate, score }
  })
  return scored
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
    .slice(0, Math.max(1, max))
    .map(s => s.candidate)
}

/**
 * What the model is told after it invents a tool name.
 *
 * It has to name the invented tool, say plainly that no such tool exists, and give the real
 * names — otherwise the next plan is the same guess. The instruction is explicit because the
 * observed failure was the model repeating prose instead of picking a real tool.
 */
export function unknownToolFeedback(invented: string, valid: string[]): string {
  // The nearest names first, then the rest of the real list, so a wrong guess is corrected by
  // fact rather than by another guess. Capped: this goes into a prompt.
  const near = closestToolNames(invented, valid, 3)
  const list = [...new Set([...near, ...valid])].slice(0, 12).join(', ')
  return `Your last reply asked for a tool named "${invented}", which is not one of my tools. `
    + `Nothing was run. The real tool names are: ${list}. `
    + 'Reply with ONE JSON object whose "tool" is exactly one of the real names above (or set "done": true with a substantive reply). '
    + 'Do not answer with prose and do not repeat the same invented name.'
}

/** The reply the user gets when the model could not name a real tool after the retries. */
export function unknownToolFailure(invented: string, valid: string[], attempts: number): string {
  const near = closestToolNames(invented, valid, 4)
  const tried = attempts <= 1 ? 'once' : `${attempts} times`
  return `I could not turn that into an action: I asked for a tool called "${invented}" ${tried}, which does not exist, so nothing ran. `
    + (near.length ? `The real tools nearest to that are ${near.join(', ')}. ` : '')
    + 'Tell me the exact step you want in your own words — for example "search your own code for X" — and I will do that instead.'
}

/**
 * Tools that do one thing once: repeating a successful call is a duplicate, not a new attempt.
 *
 * A lookup is deliberately NOT one of these — running web.search twice returns the same links,
 * so "done" would be a false answer to the request. A start/apply really did happen, so
 * "done, I stopped instead of doing it twice" is the true thing to say.
 */
export const ONE_SHOT_TOOLS = new Set([
  'browser.open', 'browser.openExternal', 'browser.navigate', 'browser.click', 'browser.type',
  'shell.execute', 'process.start', 'filesystem.write', 'filesystem.delete',
  'computer.click', 'computer.type', 'computer.key',
  'developer.start', 'selfwork.apply', 'setup.runInstall', 'setup.createVm', 'evolution.install',
])

// ── 2. A step with neither a tool call nor an answer ─────────────────────────

/** How many times a turn may re-ask for an action before it reports the empty step. */
export const MAX_EMPTY_STEP_RETRIES = 2

/**
 * True when a reply is only an acknowledgement, so the turn would end with nothing done.
 *
 * Kept short and anchored: a real answer may begin with "On it" but continues; this only
 * matches a whole reply that is the acknowledgement and nothing else.
 */
export function isAcknowledgementOnly(reply: string | undefined): boolean {
  const t = String(reply ?? '').trim().replace(/^["'“”]+|["'“”]+$/g, '')
  if (!t) return true
  if (t.length > 80) return false
  // A trailing form of address is part of the acknowledgement, not new content:
  // "On it, My Lady." is the exact sentence that ended a live turn with nothing done.
  const body = t
    .replace(/[.!,…\s]+$/, '')
    .replace(/[,;:]*\s*(?:my\s+\w+|sir|ma'?am|madam|boss|chief|friend|ace)\s*$/i, '')
    .trim()
  return /^(on it|ok|okay|sure|got it|alright|all right|working on it|i'?m on it|i will do (it|that)|i'?ll do (it|that)|yes|yep|understood|starting( now)?|done|consider it done)\b$/i.test(body)
}

/**
 * True when this plan is an empty step: it ends the turn with nothing done and nothing said.
 *
 * `pageAnswerAvailable` is true when the turn already holds a real answer taken from a page
 * it read — then ending is correct, not empty, whatever the model said. A malformed plan is
 * NOT this case: it already had its own corrective reprompt inside the planner, and is
 * reported as a planning failure rather than retried a third time.
 */
export function isEmptyPlan(
  plan: { done?: boolean; tool?: string; reply?: string; _planningFailed?: boolean; _emptyStep?: boolean },
  opts: { pageAnswerAvailable?: boolean } = {},
): boolean {
  if (opts.pageAnswerAvailable) return false
  if (plan._planningFailed) return false
  if (plan._emptyStep) return true
  if (!plan.done) return false
  if (plan.tool) return false
  return isAcknowledgementOnly(plan.reply)
}

/**
 * The instruction given back to the model when a step came out empty.
 *
 * It says what went wrong in the model's own terms and asks for one action, because the
 * observed failure was a friendly acknowledgement followed by no step at all.
 */
export function emptyStepFeedback(opts: { said?: string; task: string; stepsRan: number }): string {
  const said = String(opts.said ?? '').trim()
  const head = said
    ? `Your last reply was only "${said.slice(0, 80)}" — an acknowledgement, with no tool call and no result.`
    : 'Your last reply contained no tool call and no result.'
  const state = opts.stepsRan === 0
    ? 'Nothing has been done yet for this request.'
    : `You have completed ${opts.stepsRan} step(s), and the request is not finished.`
  return `${head} ${state} `
    + `The request was: "${String(opts.task ?? '').slice(0, 300)}". `
    + 'You must take one concrete action now: reply with a single JSON object whose "tool" is a real tool name and whose "done" is false. '
    + 'Do not reply with prose, an acknowledgement, or "done": true unless the request genuinely is finished and you can say what was produced.'
}

// ── 3. A repeat with no progress ─────────────────────────────────────────────

/** The same tool and the same arguments twice in one turn is a repeat, not a new attempt. */
export const IDENTICAL_REPEAT_LIMIT = 2

/** The same tool this many times in a row, with nothing else in between, is no progress. */
export const NO_PROGRESS_LIMIT = 3
/** Lookups get one more, because a lookup with slightly different inputs can be a real refinement. */
export const NO_PROGRESS_LOOKUP_LIMIT = 4

export type RepeatKind = 'identical' | 'no-progress'

export interface RepeatTrip {
  kind: RepeatKind
  tool: string
  /** How many times that tool actually ran before this attempt. */
  ran: number
}

/** The shape the repeat guard needs from the turn's step history. */
export interface RanStep {
  tool: string
  params: Record<string, unknown>
  result: { success: boolean }
  /** True when the step ran but its own check said the effect did not happen. */
  checkFailed?: boolean
}

/**
 * Trips when this attempt would repeat work that changed nothing.
 *
 * Two ways to trip, both read from what actually ran:
 *   - identical: the same tool with the same arguments already RAN AND CHECKED OUT, so running
 *     it again can only return the same thing;
 *   - no-progress: the same tool ran `limit` times in a row (one more for lookups) with no
 *     other tool between them, so nothing about the machine changed in between.
 *
 * A step whose result failed, or whose check said the effect did not happen, is left to the
 * failure-cycle guard: retrying it is a recovery attempt, not a repeat of work that worked.
 */
export function checkRepeat(
  history: RanStep[],
  tool: string,
  params: unknown,
  opts: { isLookup?: boolean } = {},
): RepeatTrip | null {
  const settledOk = (s: RanStep) => s.result.success && !s.checkFailed

  const key = stableParams(params)
  const sameArgs = history.filter(s => s.tool === tool && stableParams(s.params) === key && settledOk(s))
  if (sameArgs.length >= IDENTICAL_REPEAT_LIMIT - 1) {
    return { kind: 'identical', tool, ran: sameArgs.length }
  }

  let run = 0
  for (let i = history.length - 1; i >= 0 && history[i].tool === tool; i--) run++
  const limit = opts.isLookup ? NO_PROGRESS_LOOKUP_LIMIT : NO_PROGRESS_LIMIT
  if (run >= limit) {
    const trailing = history.slice(history.length - run)
    if (trailing.some(s => !settledOk(s))) return null
    return { kind: 'no-progress', tool, ran: run }
  }
  return null
}

/** Arguments in a stable form: sorted keys, trimmed strings, no trailing slash on a URL. */
export function stableParams(params: unknown): string {
  try {
    return JSON.stringify(params, (_k, v) => {
      if (typeof v === 'string') {
        const t = v.trim()
        return /^https?:\/\//i.test(t) ? t.replace(/\/+$/, '') : t
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return Object.fromEntries(Object.keys(v).sort().map(k => [k, (v as Record<string, unknown>)[k]]))
      }
      return v
    }) ?? 'undefined'
  } catch { return String(params) }
}


/**
 * What the user reads when the repeat guard stops a turn.
 *
 * It has to say (a) which tool repeated and how many times, (b) what the run was trying to
 * do, and (c) what it did not manage to do. The old reply was a count and a pile of links.
 */
export function repeatReply(opts: {
  trip: RepeatTrip
  goal: string
  whatItFound?: string
}): string {
  const goal = String(opts.goal ?? '').trim().slice(0, 300)
  const times = Math.max(1, opts.trip.ran)
  const head = opts.trip.kind === 'identical'
    ? `I ran ${opts.trip.tool} again with the same arguments (${times} time${times === 1 ? '' : 's'}) and it can only return the same thing, so I stopped instead of looping.`
    : `I kept running ${opts.trip.tool} (${times} time${times === 1 ? '' : 's'}) without anything changing in between, so I stopped instead of looping.`
  const trying = goal ? `\n\nWhat I was trying to do: "${goal}".` : ''
  const unfinished = `\n\nI did not finish it that way, and I am not going to report the repeats as if they were the answer.`
  const found = opts.whatItFound ? `\n\nWhat the last run returned:\n${opts.whatItFound.slice(0, 2500)}` : ''
  return `${head}${trying}${unfinished}${found}`
}

// ── 4. A plan written as prose instead of a tool call ────────────────────────
//
// Observed twice in his chat, from the same request: "https://cantina.xyz" and
// "https://bounties.cantina.xyz/cantina/bug-bounty read scope and do bounty" both came back as
// a numbered plan ("Navigate to the Site / Identify the Specific Page / Perform XSS Testing")
// with no tool call, and Goga then caught itself: "that reply was only text, and nothing ran".
// The catch was correct but the work never happened, and the follow-up ("ok") was answered with
// "What would you like me to proceed with?" — the request was dropped instead of re-issued.

/** How many times a turn may re-issue the original request after describing instead of acting. */
export const MAX_DESCRIBED_INSTEAD_OF_ACTED = 2

/**
 * True when a reply is a plan of steps with nothing done — a numbered list, or the
 * "Step 1 / Navigate to / Identify the / Perform …" shape the model produced.
 *
 * Kept narrow: a reply that reports a result and then lists what it did is not this, because
 * it does not open with a numbered plan and it usually names a tool's output.
 */
export function isPlanWithoutAction(reply: string | undefined): boolean {
  const t = String(reply ?? '').trim()
  if (t.length < 40) return false
  const numbered = /^\s*(?:1[.)]|Step\s*1\b|\*\s*\d)/im.test(t) || (t.match(/^\s*\d[.)]\s+\S/gm) ?? []).length >= 2
  if (!numbered) return false
  // A plan is made of future-tense intentions, not results.
  const intention = /\b(?:navigate|identify|perform|test|check|inspect|open|visit|then|next|first|second|third|steps?|plan|approach)\b/i.test(t)
  return intention
}

/**
 * The instruction that turns "describe it" into "do it", carrying the user's own words.
 *
 * The original text is preserved verbatim — a URL in it is how the run knows what it is
 * working on — and the instruction is explicit because the observed failure was the model
 * answering a plan instead of taking the first step.
 */
export function actOnOriginalInstruction(userText: string, opts: { attempt: number; max?: number } = { attempt: 1 }): string {
  const original = String(userText ?? '').trim()
  const max = opts.max ?? MAX_DESCRIBED_INSTEAD_OF_ACTED
  return `${original}

[ACTION REQUIRED — this is not a request for a plan. Your last reply described steps and ran no tool, so nothing happened. `
    + `Take the FIRST concrete step now: reply with one JSON object whose "tool" is a real tool name and whose "done" is false. `
    + `The request above is unchanged; keep every address in it exactly as written. `
    + `Do not answer with a plan, a numbered list, or an explanation. (Attempt ${opts.attempt} of ${max}.)]`
}

/**
 * True when a turn that described instead of acting should be re-issued.
 *
 * `alreadyRetried` is the bounded part: a turn that keeps producing plans is not re-issued
 * forever, it is reported.
 */
export function shouldActInsteadOfDescribing(opts: {
  reply: string
  userText: string
  alreadyRetried: number
  agentBusy: boolean
  max?: number
}): boolean {
  if (opts.agentBusy) return false
  if (opts.alreadyRetried >= (opts.max ?? MAX_DESCRIBED_INSTEAD_OF_ACTED)) return false
  // There must be something to act on: a bare "write me a plan" is a plan, correctly.
  if (!namesATarget(opts.userText)) return false
  return isPlanWithoutAction(opts.reply)
}

/** True when a message names somewhere to act, even with no verb: "https://cantina.xyz". */
export function namesATarget(text: string): boolean {
  return /https?:\/\/\S+/i.test(text)
    || /\bwww\.\S+/i.test(text)
    || /\b[a-z0-9-]+\.(?:com|org|net|io|ai|dev|app|co|xyz|sh|so|gg|me)\b/i.test(text)
}

/**
 * What the user reads after the bound is spent and the request still was not acted on.
 *
 * It names the task it could not complete, and the address in it, instead of asking the user
 * to describe the task they already described.
 */
export function describedNotActedFailure(opts: { userText: string; attempts: number; lastReply?: string }): string {
  const original = String(opts.userText ?? '').trim().slice(0, 300)
  const url = original.match(/https?:\/\/\S+/i)?.[0]?.replace(/[.,;:]+$/, '')
  const plan = String(opts.lastReply ?? '').trim()
  const planNote = plan && isPlanWithoutAction(plan)
    ? '\n\nThe last thing I produced was a description of steps, not a step. I am not going to pass that off as the work.'
    : ''
  return `I could not carry this out: "${original}". I described what to do ${opts.attempts} time${opts.attempts === 1 ? '' : 's'} instead of doing it, so nothing ran on your computer.`
    + (url ? ` The address in your request was ${url}, and I did not reach it.` : '')
    + planNote
    + '\n\nWhat would settle it: name the single first step you want taken (for example "read that page with your browser and tell me its scope"), and I will run that one step.'
}

// ── 5. One approval for one action ───────────────────────────────────────────

/** The identity of an intended action: the tool and exactly what it was given. */
export function actionKey(tool: string, params: unknown): string {
  return `${tool}|${stableParams(params)}`
}

export type ApprovalAsk = 'new' | 'already-approved'

export interface ApprovalDecision {
  ask: boolean
  reason: ApprovalAsk
  /** An earlier prompt that is no longer the intended action, so it must not stay live. */
  supersededId: string | null
}

/**
 * Binds approval prompts to actions for one turn.
 *
 * The rule: one intended action produces one prompt. Asking again for the SAME action is
 * suppressed (it was already answered), and when the action CHANGES the earlier prompt is
 * superseded rather than left live next to the new one — which is how two `developer.start`
 * prompts with different preambles appeared for a single request.
 */
export class ApprovalBinder {
  private last: { key: string; id: string } | null = null
  private granted = new Set<string>()
  private asked = 0

  /** How many prompts this binder has actually let through. */
  get prompts(): number { return this.asked }

  /** Called before a prompt is shown. */
  before(key: string): ApprovalDecision {
    if (this.granted.has(key)) return { ask: false, reason: 'already-approved', supersededId: null }
    // An earlier prompt for a DIFFERENT action is stale the moment a new one is intended:
    // leaving both live is what produced two developer.start asks for one request.
    const supersededId = this.last && this.last.key !== key ? this.last.id : null
    return { ask: true, reason: 'new', supersededId }
  }

  /** The prompt is now live with this id. */
  opened(key: string, id: string): void {
    this.last = { key, id }
    this.asked++
  }

  /** The prompt was answered (approved or denied). */
  settled(key: string, approved: boolean): void {
    if (approved) this.granted.add(key)
  }

  /** Drop everything (Stop, or the start of a new turn). */
  reset(): void {
    this.last = null
    this.granted.clear()
    this.asked = 0
  }
}

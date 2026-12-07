/**
 * Self-improvement types.
 *
 * "Self-improving" here means: a supervised loop that reads Goga's own source, writes a
 * change on a private copy, proves it with the typechecker and the test suite, and only
 * touches the running code when the user approves — with a snapshot kept so a break can be
 * undone. It is not unrestricted self-modification, and the guard list in
 * services/evolution/guard.ts is enforced in code, not suggested in a prompt.
 */

export type RunStage =
  | 'review'        // reading its own source read-only
  | 'propose'       // writing up weaknesses and a change
  | 'apply'         // applying to a private copy (workspace-write)
  | 'verify'        // typecheck + tests
  | 'self-review'   // post-diff review for security, correctness, reliability and regressions
  | 'proposal-only' // a diff was produced but NOT executed/verified (no OS-enforced containment)
  | 'awaiting'      // change proved, waiting for the user's approval to become the running version
  | 'install'       // applying to the real tree, rebuild, retest
  | 'done'          // installed, not reloaded
  | 'rolled-back'   // broke the build or the tests; snapshot restored
  | 'refused'       // a guardrail stopped it
  | 'failed'

export interface EvolutionEvent {
  id: number
  time: string
  stage: RunStage
  text: string
}

export interface Weakness {
  title: string
  area: string
  problem: string
  /** Files the model actually read when it noticed this. */
  files: string[]
}

/** Source evidence a run collected: the commit it worked against and the exact files/functions. */
export interface SourceEvidence {
  /** The real tree's HEAD when the run started — what the change was proved against. */
  baselineCommit: string | null
  /** Concrete, cited source locations (file[:line][ function]) the finding rests on. */
  citations: string[]
  /** The regression test written to reproduce the defect. */
  regressionTest: string | null
  note: string
}

/**
 * A structured regression report proving the red→green was genuine: the same test (by hash), run
 * before the fix (a real assertion failure, non-zero exit, no skips) and again after (a clean
 * pass), with identical case identities and counts. `verified` is true only when every condition
 * held. This is recorded on the run and is required before a change can be installed.
 */
export interface RegressionReport {
  testFile: string
  /** sha256 of the regression-test file; identical in the before and after runs. */
  testHash: string
  testHashUnchanged: boolean
  /** The "negative test" before the correction. */
  before: { exitCode: number; failed: number; passed: number; skipped: number }
  /** The same test after the correction. */
  after: { exitCode: number; failed: number; passed: number; skipped: number }
  /** Case identities (full names) seen; identical across before and after when the reporter gave them. */
  caseIdentities: string[]
  /** True only when BOTH runs produced a parseable structured (JSON) report — text-only/mixed is rejected. */
  structuredEvidence: boolean
  /** True only when the red failure is a genuine assertion failure (not a thrown runtime exception). */
  assertionFailureProven: boolean
  /** The assertion-failure message captured as evidence (empty when not proven). */
  assertionEvidence: string
  /** True when the red run failed with a thrown runtime exception (a crash) — disqualifies it. */
  runtimeExceptionInRed: boolean
  noSkips: boolean
  identitiesMatch: boolean
  /** True when every executed test carried an identity (no missing case names in a structured report). */
  identitiesComplete: boolean
  /** True when each run's DECLARED totals match the actual per-status case counts and identities. */
  countsReconcile: boolean
  countsMatch: boolean
  verified: boolean
  reason: string
}

/** One finding of the post-diff self-review. A `block` finding stops the run before approval. */
export interface SelfReviewFinding {
  area: 'security' | 'correctness' | 'reliability' | 'regression' | 'citations'
  severity: 'block' | 'note'
  text: string
}

/** The post-diff self-review: deterministic checks over the actual diff, plus advisory model notes. */
export interface SelfReview {
  findings: SelfReviewFinding[]
  /** Citations confirmed against files the loop actually inspected. */
  verifiedCitations: string[]
  /** Cited files that were NOT among the inspected files — dropped from the evidence. */
  unverifiedCitations: string[]
  /** True when any finding is a `block`: the change is refused, not offered for approval. */
  blocked: boolean
  /** The model's own review prose, recorded as advisory only (never a substitute for the checks). */
  modelNotes: string
}

/**
 * A one-time approval, bound to exactly the change the user was shown. `install` rejects a
 * token whose run, patch hash or baseline no longer matches, and one that was already used.
 */
export interface ApprovalToken {
  runId: string
  /** sha256 of the proved diff the user saw. */
  patchHash: string
  /** The real tree's HEAD the change was proved against. */
  baselineCommit: string | null
}

export interface EvolutionRun {
  id: string
  goal: string
  startedAt: string
  finishedAt: string | null
  stage: RunStage
  /** Weaknesses written up during the read-only review. */
  weaknesses: Weakness[]
  summary: string
  files: string[]
  diff: string
  /** Ref, so the exact starting tree can be recovered. */
  snapshotRef: string | null
  /** Guards a change would have crossed (empty when it did not touch them). */
  guardHits: { path: string; why: string }[]
  buildPassed: boolean | null
  testsPassed: boolean | null
  /** True once the regression was proved to FAIL on the current code, then PASS after the fix. */
  redProven: boolean | null
  /** sha256 of the proved diff; the approval is bound to this. */
  patchHash: string | null
  /** The real tree's HEAD the change was proved against. */
  baselineCommit: string | null
  /** True once this run's approval has been consumed by an install (no reuse). */
  approvalConsumed: boolean
  /** After a rollback: whether the touched files were verified restored to their pre-install content. */
  restoreVerified: boolean | null
  /** True only when the change was executed and proved under real containment; install requires it. */
  verified: boolean | null
  /** The isolation mechanism the proof ran under (null when execution was withheld — proposal-only). */
  containment: string | null
  /** The post-diff self-review (security, correctness, reliability, regressions, citations). */
  selfReview: SelfReview | null
  /** The structured regression report proving the red→green; required before install. */
  regressionReport: RegressionReport | null
  /** The source evidence behind the finding and the reproduction. */
  evidence: SourceEvidence | null
  installNote: string | null
  error: string | null
  events: EvolutionEvent[]
}

export interface LearningNote {
  id: string
  kind: 'taught' | 'worked' | 'failed' | 'code'
  text: string
  /** Where it came from: a chat message, a run id, a file. */
  source: string
  createdAt: string
  /** How many times this note has been used in a prompt. */
  used: number
}

export interface SkillRecord {
  id: string
  name: string
  whenToUse: string
  steps: string[]
  /** The run or conversation that produced it. */
  origin: string
  createdAt: string
  used: number
  /** Tools the skill is built on, so it can be checked for stale names. */
  tools: string[]
}

export interface EvolutionState {
  running: boolean
  /** True when a proved change is waiting for approval. */
  pendingApproval: boolean
  /** The one-time token the user must send back to install the pending change (null when none). */
  approvalToken: ApprovalToken | null
  stage: RunStage
  current: EvolutionRun | null
  history: EvolutionRun[]
  learning: LearningNote[]
  skills: SkillRecord[]
  /** Tools registered at runtime by a self-improvement run. */
  dynamicTools: { name: string; description: string; registeredAt: string }[]
}

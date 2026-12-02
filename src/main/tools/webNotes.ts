import { ToolRegistry } from './registry'
import { webLearn, noteMayAct, whyNoteMayNotAct, describeNote, ageDays, type VerifiedNote } from '../services/webLearning'

const reg = ToolRegistry.getInstance()

/**
 * Review, forget and guard what was learned from the web.
 *
 * The verified-note policy lives in webLearning.ts. These tools are how it is used: `web.notes`
 * lists what is saved with its status and age, `web.notes.forget` removes one or all matching a
 * topic, and `web.notes.verified` is the only door anything that ACTS may use — it hands back
 * verified notes and refuses the rest by name and reason. Read-only chat recall (`web.notes.recall`)
 * may use an unverified note but always labels it.
 */

reg.register({
  name: 'web.notes',
  description: 'List the notes saved from web research, newest first, each with its status (verified / unverified / conflicting), how many independent sources back it, its age, and whether it is stale. Read-only.',
  parameters: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['verified', 'unverified', 'conflicting'], description: 'Optional: only notes with this status.' },
    },
  },
  riskLevel: 'low', reversible: true, category: 'memory',
}, async p => {
  const wl = webLearn(); if (!wl) return { success: false, error: 'web-note store is not running' }
  let list = wl.list()
  if (p.status) list = list.filter(n => n.status === p.status)
  if (!list.length) return { success: true, data: 'No web notes saved' + (p.status ? ` with status ${p.status}.` : ' yet. Say "research <topic> online" and I will read pages and save what they say.') }
  const lines = list.map((n, i) => describeNote(n, i + 1))
  return { success: true, data: `${list.length} web note(s):\n\n${lines.join('\n\n')}` }
})

reg.register({
  name: 'web.notes.forget',
  description: 'Forget saved web notes by id, or every note whose topic or claim matches a topic word. A stale note is forgotten the same way; forgetting is the only thing that deletes a note.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'number', description: 'The note id (from web.notes).' },
      topic: { type: 'string', description: 'Or: forget every note whose topic or claim contains this word or phrase.' },
    },
  },
  riskLevel: 'low', reversible: false, category: 'memory',
}, async p => {
  const wl = webLearn(); if (!wl) return { success: false, error: 'web-note store is not running' }
  if (typeof p.id === 'number') {
    const ok = wl.forget(p.id)
    return ok ? { success: true, data: `Forgot web note ${p.id}.` } : { success: false, error: `no web note with id ${p.id}` }
  }
  if (typeof p.topic === 'string' && p.topic.trim()) {
    const n = wl.forget({ topic: p.topic })
    return n > 0 ? { success: true, data: `Forgot ${n} web note(s) matching "${p.topic}".` } : { success: false, error: `no web notes matched "${p.topic}"` }
  }
  return { success: false, error: 'give an id or a topic' }
})

reg.register({
  name: 'web.notes.verified',
  description: 'The ONLY source of web research anything that acts may use: returns notes that are verified (two or more independent sources, current, not stale). Every other matching note is refused here with its reason. Use this before letting web research drive any tool argument, command or change.',
  parameters: {
    type: 'object',
    properties: { question: { type: 'string', description: 'What the note is needed for.' } },
    required: ['question'],
  },
  riskLevel: 'low', reversible: true, category: 'memory',
}, async p => {
  const wl = webLearn(); if (!wl) return { success: false, error: 'web-note store is not running' }
  const { usable, refused } = wl.actingNotes(String(p.question ?? ''))
  if (!usable.length) {
    const why = refused.length ? `\nRefused:\n${refused.map(r => ` - "${r.note.claim}" — ${r.why}`).join('\n')}` : ''
    return { success: false, error: `No verified web note backs "${p.question}". An unverified or conflicting note may not feed an action.${why}` }
  }
  const lines = usable.map((n: VerifiedNote, i) => `${describeNote(n, i + 1)}`)
  const refusedLine = refused.length ? `\n\nNot usable for action:\n${refused.map(r => ` - "${r.note.claim}" — ${r.why}`).join('\n')}` : ''
  return { success: true, data: `Verified notes usable for this action (${ageDays(usable[0].createdAt)} days old or newer):\n\n${lines.join('\n\n')}${refusedLine}` }
})

reg.register({
  name: 'web.notes.recall',
  description: 'Answer a question from saved web research, with each note labelled VERIFIED / UNVERIFIED / CONFLICTING, its independent-source count and its age. Read-only: it never acts. Use it to answer; use web.notes.verified when something must act.',
  parameters: {
    type: 'object',
    properties: { question: { type: 'string', description: 'The question to answer from saved notes.' } },
    required: ['question'],
  },
  riskLevel: 'low', reversible: true, category: 'memory',
}, async p => {
  const wl = webLearn(); if (!wl) return { success: false, error: 'web-note store is not running' }
  try { return { success: true, data: await wl.answer(String(p.question ?? '')) } }
  catch (err) { return { success: false, error: err instanceof Error ? err.message : String(err) } }
})

reg.register({
  name: 'web.notes.recheck',
  description: 'Re-check whether every saved web note\'s sources still resolve. A note whose sources no longer resolve is marked STALE on record — never deleted silently. Needs network access to the same public pages the notes came from.',
  parameters: { type: 'object', properties: {} },
  riskLevel: 'low', reversible: true, category: 'memory',
}, async () => {
  const wl = webLearn(); if (!wl) return { success: false, error: 'web-note store is not running' }
  const { checked, stale } = await wl.recheck()
  return { success: true, data: `Re-checked ${checked} note(s); ${stale} are now stale (kept on record, marked).` }
})

export { noteMayAct, whyNoteMayNotAct }

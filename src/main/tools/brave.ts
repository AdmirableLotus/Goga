import { ToolRegistry } from './registry'
import { braveCantinaSession, READ_HOSTS } from '../services/browser/braveSession'
import { everydayAttachInstructions } from '../../shared/braveMode'
import { resolveBravePath } from '../adapters/browser'

/**
 * Chat-side Brave controls.
 *
 * The Cantina session had `brave:openForCantina`, `brave:checkSignedIn` and `brave:closeCantina`
 * as page buttons only, so a chat request to attach could not reach the session at all — which is
 * why a Cantina run from chat ended at "nothing answered on port 9222" with no way to act on it.
 * These are the same three operations the Security page presses, registered as tools so chat can
 * drive them and get the session's own words back.
 *
 * Nothing here widens anything: attaching starts Goga's own Brave tab (or attaches to the user's
 * everyday Brave over its debugging port), the sign-in check reads the page, and closing drops
 * Goga's tab. No request to any target is sent, and no credential is entered.
 */

const reg = ToolRegistry.getInstance()

function statusLine(s: {
  state: string; mode: string; message: string; debugPort: number | null
  tab: { url: string; title: string } | null
}): string {
  const where = s.tab ? `Tab: ${s.tab.title || '(no title)'} — ${s.tab.url}` : 'No tab attached yet.'
  const port = s.mode === 'everyday' ? ` Looking for the debugging port ${s.debugPort ?? ''}.` : ''
  return `${s.message.trim()}${port}\n${where}`
}

reg.register({
  name: 'brave.attach',
  description: 'Attach Goga to the Brave it uses for Cantina: in everyday mode it connects to the Brave already running on its debugging port, in own-profile mode it starts Brave in Goga\'s own profile. Opens Goga\'s own tab at the Cantina bug-bounty page and reports what the page says about the sign-in. Sends no request to any target and enters no credentials. If nothing answers on the port, it says exactly what to start Brave with.',
  parameters: { type: 'object', properties: {}, required: [] },
  riskLevel: 'low', reversible: true, category: 'browser',
}, async () => {
  try {
    const s = await braveCantinaSession().open()
    const ok = s.state !== 'stopped' && s.state !== 'disconnected'
    if (!ok) {
      // Name the concrete blocker and the exact next step, rather than a generic retry.
      const next = s.mode === 'everyday' ? everydayAttachInstructions(resolveBravePath()) : s.message
      return { success: false, error: `${s.message.trim()}\n\nNext: ${next}` }
    }
    return { success: true, data: statusLine(s) }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
})

reg.register({
  name: 'brave.checkSignedIn',
  description: 'Read the Cantina page Goga\'s Brave tab is on and say whether that page shows the user as signed in. Reads the page only — never cookies, storage or tokens — and reports what it saw. Read-only.',
  parameters: { type: 'object', properties: {}, required: [] },
  riskLevel: 'low', reversible: true, category: 'browser',
}, async () => {
  try {
    const s = await braveCantinaSession().checkSignedIn()
    return { success: true, data: statusLine(s) }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
})

reg.register({
  name: 'brave.closeCantina',
  description: 'Drop the Cantina Brave session: in everyday mode this closes only the tab Goga opened and leaves the user\'s browser running; in own-profile mode it closes the Brave window Goga started.',
  parameters: { type: 'object', properties: {}, required: [] },
  riskLevel: 'low', reversible: true, category: 'browser',
}, async () => {
  try {
    const s = await braveCantinaSession().close()
    return { success: true, data: `Closed. ${s.message}` }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
})

/** The host list the Brave session reads, so a reply can state the limit rather than imply it. */
export const BRAVE_READ_HOSTS = READ_HOSTS

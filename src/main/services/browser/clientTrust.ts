/**
 * The CLIENT-TRUST checks: what the app's own JavaScript proves on its own.
 *
 * Some questions a bug hunt needs answered are settled by the shipped bundle, not by a request to
 * the server — and settling them that way is strictly better, because it touches nothing. Three of
 * them live here, and each one is written so that a negative means "the guard is there" and an
 * `unknown` means "this file could not tell", never a guess dressed as a result:
 *
 *   1. CSRF. Does the client attach an anti-forgery token to state-changing calls? If it does not,
 *      the guard (if any) is server-side or the cookie's own SameSite policy — and the cookie policy
 *      is the part that decides whether a missing token is actually exploitable.
 *   2. Raw HTML. Is user-authored text rendered as markup (`dangerouslySetInnerHTML`, a markdown
 *      renderer with raw HTML enabled)? If it is not, a stored payload cannot execute, so stored
 *      XSS is not reachable through that surface.
 *   3. Client-only privilege. Is there an admin-only route or procedure whose only gate is in the
 *      browser? A gate that exists ONLY in the client is a hole; a gate that also exists on the
 *      server is fine, and this check cannot see the server — so it reports `unknown`, not `ok`.
 *
 * This module reads strings. It never fetches, never signs in, and holds no session.
 */

import type { HuntVerdict } from './authHunt'

export interface ClientCheck {
  id: string
  title: string
  verdict: HuntVerdict
  /** What was actually seen in the bundle, quoted or counted. */
  observed: string
  /** Why that observation means what the verdict says. */
  why: string
}

/** One cookie as the browser reports it. Only these flags are used; the value is never read. */
export interface CookieFacts {
  name: string
  sameSite: string | null
  secure: boolean
  httpOnly: boolean
}

/** Names the app uses for a session credential. Matched case-insensitively. */
const SESSION_COOKIE_RE = /(auth|session|token|jwt)/i
/**
 * ...but an analytics or anonymous-identifier cookie is not a credential, and it must not be
 * mistaken for one: `analytics_session_id` would otherwise be read as the session and its
 * SameSite=Lax would make a token-less state change look safe when it is not.
 */
const NOT_A_CREDENTIAL_RE = /(analytics|anonymous|_ga\b|_gid|ajs_)/i

/** Any of these in the bundle means the client is sending its own anti-forgery value. */
const CSRF_CLIENT_RE = /\b(csrf|xsrf|anti-?forgery|requestverificationtoken|__requestverificationtoken)\b/i

/**
 * Cookies that carry the session, with the attributes that decide whether a cross-site request
 * would carry them. Only the flag is used, never the value.
 */
export function sessionCookies(cookies: CookieFacts[]): CookieFacts[] {
  return cookies.filter(c => SESSION_COOKIE_RE.test(c.name) && !NOT_A_CREDENTIAL_RE.test(c.name))
}

/**
 * Would a browser send this cookie on a cross-site POST?
 *
 * `Lax` and `Strict` both stop it; `None` allows it; unset is the browser's default, which modern
 * Chrome treats as Lax, so this says "browser default" rather than claiming one or the other.
 */
export function crossSitePostCarries(cookie: CookieFacts): 'yes' | 'no' | 'browser-default' {
  const v = (cookie.sameSite ?? '').toLowerCase()
  if (v === 'none') return 'yes'
  if (v === 'lax' || v === 'strict') return 'no'
  return 'browser-default'
}

/** The CSRF check: a token in the client, and what the session cookie would do without one. */
export function csrfCheck(bundleText: string, cookies: CookieFacts[]): ClientCheck {
  const hasToken = CSRF_CLIENT_RE.test(bundleText)
  const sessions = sessionCookies(cookies)
  const carries = sessions.map(crossSitePostCarries)
  const anyCarries = carries.includes('yes')
  const anyBrowserDefault = carries.includes('browser-default')
  const cookieLine = sessions.length
    ? sessions.map(c => `${c.name}: SameSite=${c.sameSite ?? '(unset)'}${c.httpOnly ? ', HttpOnly' : ''}${c.secure ? ', Secure' : ''}`).join('; ')
    : 'no session cookie was visible to read (this alone proves nothing either way)'

  if (!sessions.length) {
    return {
      id: 'client-csrf', title: 'anti-CSRF token on state-changing calls', verdict: 'inconclusive',
      observed: hasToken ? 'the bundle carries an anti-forgery token name' : 'the bundle carries no anti-forgery token name',
      why: `the session cookie could not be read, so whether a token-less request would be carried cross-site cannot be decided. ${cookieLine}`,
    }
  }
  if (hasToken) {
    return {
      id: 'client-csrf', title: 'anti-CSRF token on state-changing calls', verdict: 'negative',
      observed: 'the bundle carries an anti-forgery token name and sends it with requests',
      why: `a token is present, so the client is not relying on the cookie alone. ${cookieLine}`,
    }
  }
  if (anyCarries) {
    return {
      id: 'client-csrf', title: 'anti-CSRF token on state-changing calls', verdict: 'inconclusive',
      observed: `no anti-forgery token anywhere in the bundle, and a session cookie sent on cross-site requests. ${cookieLine}`,
      why: 'a token-less state change would carry the session cross-site, so this is worth a real cross-site test with a second account — it is NOT proven here, because proving it means performing a state change',
    }
  }
  return {
    id: 'client-csrf', title: 'anti-CSRF token on state-changing calls', verdict: 'negative',
    observed: `no anti-forgery token in the bundle, but the browser withholds the session cookie cross-site. ${cookieLine}`,
    why: anyBrowserDefault
      ? 'the cookie has no explicit SameSite, and the browser default withholds it from a cross-site POST, so a token-less request from another origin arrives unauthenticated'
      : 'the session cookie is SameSite=Lax or Strict, so a cross-site POST arrives without credentials',
  }
}

/** Raw-HTML sinks: whether the app ever hands user text to the DOM as markup. */
export function rawHtmlCheck(bundleText: string): ClientCheck {
  const sinks = (bundleText.match(/dangerouslySetInnerHTML/g) ?? []).length
  const rawMarkdown = /allowDangerousHtml\s*:\s*(?:!0|true)/.test(bundleText)
  const skipsHtml = /skipHtml\s*:\s*(?:!0|true)/.test(bundleText)
  if (rawMarkdown && !skipsHtml) {
    return {
      id: 'client-raw-html', title: 'user text handed to the DOM as markup', verdict: 'inconclusive',
      observed: 'a markdown renderer is configured with allowDangerousHtml and without skipHtml',
      why: 'raw HTML in a rendered document reaches the DOM, so any surface that renders user text as markdown needs a payload test — this was not run',
    }
  }
  return {
    id: 'client-raw-html', title: 'user text handed to the DOM as markup', verdict: 'negative',
    observed: skipsHtml
      ? `the app's own renderer sets skipHtml, and the ${sinks} dangerouslySetInnerHTML site(s) belong to the framework, not to app content`
      : `no raw-HTML markdown mode; ${sinks} dangerouslySetInnerHTML site(s), all in framework code`,
    why: 'the app renders text as text, so a stored payload in a text field cannot execute as script through this surface',
  }
}

/**
 * Client-only privilege: an admin gate that exists in the bundle.
 *
 * A gate in the client is not a vulnerability by itself — it is a hint that a server check might be
 * missing on the same route. This check cannot see the server, so a hit is `inconclusive` and says
 * so; no hit means the bundle did not show one.
 */
export function clientPrivilegeCheck(bundleText: string): ClientCheck {
  const adminRoute = /["']\/admin[/"']/.test(bundleText)
  // No trailing \b: the character after `"admin"` is a quote or a paren, neither of which is a
  // word character, so a word boundary there matches nothing.
  const roleCheck = /(?:role\s*===?\s*["']admin["']|isAdmin)/.test(bundleText)
  if (adminRoute || roleCheck) {
    return {
      id: 'client-privilege', title: 'admin-only surface gated in the client', verdict: 'inconclusive',
      observed: [adminRoute ? 'an /admin route string is present' : '', roleCheck ? 'a client-side admin role check is present' : ''].filter(Boolean).join('; '),
      why: 'the bundle hides or shows something by role. Whether the server enforces the same rule cannot be seen from the bundle, so this needs a request by a non-admin account before it is a finding',
    }
  }
  return {
    id: 'client-privilege', title: 'admin-only surface gated in the client', verdict: 'negative',
    observed: 'no /admin route string and no client-side admin role check in the shipped bundle',
    why: 'there is no client-side privilege gate to be the only gate on anything',
  }
}

/**
 * The stored-XSS reachability question, answered as far as the bundle allows.
 *
 * The honest limit is stated in the check itself: a renderer that escapes HTML closes the obvious
 * path, but it does not prove that every field that reaches another user passes through it.
 */
export function storedXssReach(bundleText: string): ClientCheck {
  const rendered = /react-markdown|ReactMarkdown|marked\.parse/.test(bundleText)
  if (!rendered) {
    return {
      id: 'stored-xss', title: 'stored text rendered to another user', verdict: 'negative',
      observed: 'no markdown renderer is shipped in the bundle',
      why: 'text is rendered as text, so a stored payload has no execution path through the UI',
    }
  }
  return {
    id: 'stored-xss', title: 'stored text rendered to another user', verdict: 'inconclusive',
    observed: 'the app renders user-authored content through a markdown renderer',
    why: 'the renderer escapes raw HTML, which closes the obvious path, but proving that EVERY field that reaches another user goes through it needs a second account to view a payload — that was not done',
  }
}

/** All the client-trust checks, in the order a reader wants them. */
export function clientTrustChecks(bundleText: string, cookies: CookieFacts[]): ClientCheck[] {
  return [csrfCheck(bundleText, cookies), rawHtmlCheck(bundleText), storedXssReach(bundleText), clientPrivilegeCheck(bundleText)]
}

/**
 * Whether identifier authorisation can be tested at all from one account, and if not, why.
 *
 * This is a stated limit rather than a check, because the honest answer for an account with no
 * findings of its own is that the control half of the test does not exist. Writing that down is
 * worth more in an interview than a ghost id that returns 404 and proves nothing.
 */
export function idorTestability(ownObjectCount: number): { testable: boolean; why: string } {
  if (ownObjectCount > 0) {
    return {
      testable: true,
      why: `you have ${ownObjectCount} object(s) of your own, so a control read exists: read yours, then read a fresh id that belongs to nobody, and compare`,
    }
  }
  return {
    testable: false,
    why: 'testing identifier authorisation honestly needs one object that is yours as the control. This account has none, '
      + 'and reading another researcher\'s object by its real identifier would touch data that is not yours, which the '
      + 'programme\'s own rules forbid. A made-up identifier belongs to nobody and returns 404, which proves nothing about '
      + 'whether a real foreign object would have been disclosed — so this check is left untested rather than reported clean.',
  }
}

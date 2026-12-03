import { describe, expect, it } from 'vitest'
import { XSS_REQUEST, excludesWordPress } from '../lab/xssRoute'

const cantinaOnly =
  'Cantina only. NOT WordPress. NOT a local reproduction. Don\'t take the local WordPress path. ' +
  'Hunt ONE real verified in-scope XSS on cantina.xyz or cantina.security. No send, no submit. Stop and ask me.'

describe('xssRoute: honour an explicit not-WordPress / in-scope exclusion', () => {
  it('XSS_REQUEST still matches (the trigger) but excludesWordPress blocks the forced wp-local route', () => {
    expect(XSS_REQUEST.test(cantinaOnly)).toBe(true)   // hunt + xss triggers routing...
    expect(excludesWordPress(cantinaOnly)).toBe(true)  // ...but the explicit exclusion stops it
  })

  it('ordinary XSS-bounty requests are not excluded', () => {
    expect(excludesWordPress('do one xss bounty for me')).toBe(false)
    expect(excludesWordPress('prove an XSS on my local WordPress copy')).toBe(false)
    expect(excludesWordPress('hunt one verified in-scope finding on Cantina')).toBe(false)
  })

  it('matches explicit exclusions', () => {
    expect(excludesWordPress('not wordpress, just cantina')).toBe(true)
    expect(excludesWordPress("don't take the local WordPress path")).toBe(true)
    expect(excludesWordPress('no local reproduction, hunt in-scope on cantina.xyz')).toBe(true)
    expect(excludesWordPress('Cantina only')).toBe(true)
    expect(excludesWordPress('NOT a local reproduction')).toBe(true)
    expect(excludesWordPress('NOT WordPress')).toBe(true)
  })
})

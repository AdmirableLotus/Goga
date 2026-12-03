import { describe, expect, it } from 'vitest'
import { chooseClasses, describeStack, detectStack, type StackObservation } from '../stackClasses'

/**
 * Class selection driven by the target's actual stack.
 *
 * The property under test: a class is present only when something the target SENT justifies it, and
 * a class that cannot apply is recorded as dropped rather than reported clean. The fixed-list bug
 * this replaces is pinned here too — a WordPress host must get the WordPress classes and a Next.js
 * host must not.
 */

const wp: StackObservation[] = [
  {
    url: 'https://careers.example.com/',
    status: 200,
    headers: { server: 'Apache/2.4.58 (Ubuntu)', 'content-type': 'text/html; charset=UTF-8' },
    body: '<link rel="stylesheet" href="/wp-content/themes/x/style.css"><script src="/wp-includes/js/a.js"></script>',
  },
]

const next: StackObservation[] = [
  {
    url: 'https://app.example.com/',
    status: 200,
    headers: { 'x-powered-by': 'Next.js', server: 'istio-envoy', 'content-type': 'text/html' },
    body: '<script id="__NEXT_DATA__" type="application/json">{}</script><script src="/_next/static/chunk.js"></script>',
  },
]

describe('reading the stack off what the target sent', () => {
  it('recognises WordPress from its own paths, and says where', () => {
    const s = detectStack(wp)
    const w = s.find(x => x.id === 'wordpress')
    expect(w).toBeTruthy()
    expect(w?.evidence).toContain('wp-content')
  })

  it('recognises Next.js, Envoy and CloudFront from headers, and the bundle from the HTML', () => {
    const ids = detectStack(next).map(s => s.id)
    expect(ids).toContain('nextjs')
    expect(ids).toContain('api-gateway')
    expect(ids).toContain('spa')
  })

  it('reports the CDN by its own header rather than guessing one', () => {
    const s = detectStack([{ url: 'https://x.example/', headers: { via: '1.1 abc.cloudfront.net (CloudFront)' }, body: '<html></html>' }])
    expect(s.find(x => x.id === 'cdn')?.evidence).toContain('CloudFront')
  })

  it('reports no stack at all rather than inventing one', () => {
    const s = detectStack([{ url: 'https://plain.example/', headers: { server: 'nginx', 'content-type': 'text/html' }, body: '<html><body>hi</body></html>' }])
    expect(s).toEqual([])
    expect(describeStack(s)).toContain('No stack signature')
  })
})

describe('choosing classes from the stack', () => {
  it('always includes the baseline classes', () => {
    const plan = chooseClasses([])
    for (const cls of ['reflection', 'open-redirect', 'authorization', 'stored-xss', 'missing-headers'] as const) {
      expect(plan.chosen.map(c => c.cls)).toContain(cls)
    }
  })

  it('gives a WordPress host the WordPress classes and a Next host none of them', () => {
    const w = chooseClasses(detectStack(wp)).chosen.map(c => c.cls)
    expect(w).toContain('wordpress-rest')
    expect(w).toContain('wordpress-xmlrpc')
    expect(w).toContain('wordpress-login')
    expect(w).toContain('plugin-surface')

    const n = chooseClasses(detectStack(next)).chosen.map(c => c.cls)
    expect(n).not.toContain('wordpress-rest')
    expect(n).toContain('next-stack')
  })

  it('never adds a stack class for a stack that was not observed', () => {
    const plan = chooseClasses([{ id: 'something-else', evidence: 'x' }])
    expect(plan.chosen.every(c => c.tier === 'baseline')).toBe(true)
  })

  it('adds each class once even when two observations prove the same stack', () => {
    const plan = chooseClasses([{ id: 'wordpress', evidence: 'a' }, { id: 'WordPress', evidence: 'b' }])
    expect(plan.chosen.filter(c => c.cls === 'wordpress-rest')).toHaveLength(1)
  })

  it('names the observation that justified each stack class', () => {
    const plan = chooseClasses(detectStack(next))
    const n = plan.chosen.find(c => c.cls === 'next-stack')
    expect(n?.basis).toContain('X-Powered-By')
  })

  it('drops a class the target makes meaningless, and records why rather than calling it clean', () => {
    const plan = chooseClasses([
      { id: 'no-html', evidence: 'answered application/json with no HTML' },
      { id: 'json-only-api', evidence: 'application/json only' },
    ])
    expect(plan.chosen.map(c => c.cls)).not.toContain('stored-xss')
    expect(plan.chosen.map(c => c.cls)).not.toContain('open-redirect')
    expect(plan.dropped.find(d => d.cls === 'stored-xss')?.why).toContain('no HTML')
  })
})

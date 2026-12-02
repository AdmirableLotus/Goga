import React, { useEffect, useState } from 'react'
import type { MemoryEntry } from '@shared/types'
import type { GogaFact } from '@shared/types'
import type { WebNoteView, WebNotePolicy } from '@shared/webNotes'
import { PageHeader, Card, Field, EmptyState, Chip } from '../components/ui'

const CATEGORY_TONE: Record<string, 'accent' | 'ok' | 'warn' | undefined> = {
  about_user: 'accent',
  preference: 'ok',
  learned: 'warn',
  event: undefined,
}

const STATUS_TONE: Record<string, 'ok' | 'warn'> = {
  verified: 'ok',
  unverified: 'warn',
  conflicting: 'warn',
}

export default function MemoryPage() {
  const [entries, setEntries] = useState<MemoryEntry[]>([])
  const [facts, setFacts] = useState<GogaFact[]>([])
  const [webNotes, setWebNotes] = useState<WebNoteView[]>([])
  const [policy, setPolicy] = useState<WebNotePolicy | null>(null)
  const [forgetTopic, setForgetTopic] = useState('')
  const [tab, setTab] = useState<'facts' | 'web' | 'store'>('facts')
  const [key, setKey] = useState('')
  const [value, setValue] = useState('')

  const loadAll = async () => {
    setEntries(await window.goga.invoke('memory:list'))
    setFacts(await window.goga.invoke('brain:facts'))
    setWebNotes(await window.goga.invoke('webNotes:list'))
    setPolicy(await window.goga.invoke('webNotes:policy'))
  }
  useEffect(() => { loadAll() }, [])

  const forgetNote = async (id: number) => { await window.goga.invoke('webNotes:forget', { id }); loadAll() }
  const forgetByTopic = async () => {
    if (!forgetTopic.trim()) return
    const r = await window.goga.invoke('webNotes:forget', { topic: forgetTopic.trim() })
    setForgetTopic('')
    await loadAll()
    if (r.removed === 0) alert(`No web notes matched "${forgetTopic.trim()}".`)
  }
  const recheck = async () => {
    const r = await window.goga.invoke('webNotes:recheck')
    await loadAll()
    alert(`Re-checked ${r.checked} note(s); ${r.stale} marked stale (kept on record).`)
  }

  const save = async () => {
    if (!key.trim()) return
    try { await window.goga.invoke('memory:set', key.trim(), JSON.parse(value)) }
    catch { await window.goga.invoke('memory:set', key.trim(), value) }
    setKey(''); setValue(''); loadAll()
  }

  const delEntry = async (k: string) => { await window.goga.invoke('memory:delete', k); loadAll() }
  const delFact = async (id: string) => { await window.goga.invoke('brain:deleteFact', id); loadAll() }
  const clearHistory = async () => { await window.goga.invoke('brain:clearHistory'); alert('Conversation history cleared.') }

  return (
    <div className="g-page">
      <div className="g-page-inner">

        <PageHeader
          title="Memory"
          purpose="What Goga has learned about you, and the key-value store he keeps it in."
          actions={<>
            <div className="g-seg" role="group" aria-label="Memory view">
              <button aria-pressed={tab === 'facts'} onClick={() => setTab('facts')}>Learned ({facts.length})</button>
              <button aria-pressed={tab === 'web'} onClick={() => setTab('web')}>Web notes ({webNotes.length})</button>
              <button aria-pressed={tab === 'store'} onClick={() => setTab('store')}>Store ({entries.length})</button>
            </div>
            <button className="g-btn g-btn--sm" onClick={loadAll}>Refresh</button>
            {tab === 'facts' && <button className="g-btn g-btn--sm" style={{ color: 'var(--warn)' }} onClick={clearHistory}>Clear history</button>}
          </>}
        />

        {tab === 'facts' && (
          facts.length === 0 ? (
            <EmptyState
              icon="🧠"
              title="Goga hasn't learned anything yet"
              body="Start chatting — he remembers things you tell him about yourself, your preferences, and what he learns from books."
            />
          ) : (
            <Card title={`${facts.length} fact${facts.length === 1 ? '' : 's'}`}>
              {facts.map(f => (
                <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid var(--border)' }}>
                  <Chip tone={CATEGORY_TONE[f.category]}>{f.category.replace('_', ' ')}</Chip>
                  <span style={{ flex: 1, fontSize: 'var(--fs-body)' }}>{f.content}</span>
                  <span className="g-caption g-faint" style={{ flexShrink: 0 }}>{f.source} · {new Date(f.createdAt).toLocaleDateString()}</span>
                  <button className="g-btn g-btn--ghost g-btn--sm" onClick={() => delFact(f.id)} aria-label="Delete fact">✕</button>
                </div>
              ))}
            </Card>
          )
        )}

        {tab === 'web' && (
          <>
            {policy && (
              <Card title="How a web note is trusted" sub={policy.killSwitch ? `Saving is on — at most ${policy.maxPerHour} notes an hour (${policy.savedLastHour} in the last hour)` : 'Saving is OFF — the kill switch is stopping all web-note saves'}>
                <div style={{ fontSize: 'var(--fs-body)', display: 'grid', gap: 6 }}>
                  <div><Chip tone="ok">verified</Chip> {policy.verified}</div>
                  <div><Chip tone="warn">unverified</Chip> {policy.unverified}</div>
                  <div><Chip tone="warn">conflicting</Chip> {policy.conflicting}</div>
                  <div><Chip>acting</Chip> {policy.acting}</div>
                  <div><Chip>stale</Chip> {policy.stale}</div>
                </div>
              </Card>
            )}

            <Card title="Review" sub="Forget one note by id, or every note whose topic contains a word">
              <div className="g-row">
                <Field label="Forget by topic"><input className="g-input g-input--lg" value={forgetTopic} onChange={e => setForgetTopic(e.target.value)} placeholder="e.g. atr stops" /></Field>
                <button className="g-btn" onClick={forgetByTopic} disabled={!forgetTopic.trim()}>Forget matching</button>
                <button className="g-btn" onClick={recheck}>Re-check sources</button>
              </div>
            </Card>

            {webNotes.length === 0 ? (
              <EmptyState icon="🌐" title="No web notes saved" body={'Say "research <topic> online" and Goga reads a few public pages, checks whether they agree, and saves what they say with the sources and excerpts.'} />
            ) : (
              <Card title={`${webNotes.length} web note${webNotes.length === 1 ? '' : 's'}`}>
                {webNotes.map(n => (
                  <div key={n.id} style={{ padding: '10px 0', borderTop: '1px solid var(--border)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <Chip tone={STATUS_TONE[n.status]}>{n.status}</Chip>
                      <span style={{ flex: 1, fontSize: 'var(--fs-body)' }}>{n.claim}</span>
                      {n.stale && <Chip tone="warn">stale</Chip>}
                      <span className="g-caption g-faint" style={{ flexShrink: 0 }}>
                        {n.sourceCount} source{n.sourceCount === 1 ? '' : 's'} · {n.ageDays === 0 ? 'today' : `${n.ageDays}d`}
                      </span>
                      <button className="g-btn g-btn--ghost g-btn--sm" onClick={() => forgetNote(n.id)} aria-label="Forget note">✕</button>
                    </div>
                    <div className="g-caption g-faint" style={{ marginTop: 4 }}>
                      {n.sources.map(s => s.url).filter((u, i, a) => a.indexOf(u) === i).map(u => <div key={u}>{u}</div>)}
                    </div>
                    {n.status === 'conflicting' && n.positions?.map((p, i) => (
                      <div key={i} className="g-caption" style={{ marginTop: 4 }}>side {i + 1}: {p.text} — {p.sources.map(s => s.url).join(', ')}</div>
                    ))}
                  </div>
                ))}
              </Card>
            )}
          </>
        )}

        {tab === 'store' && (
          <>
            <Card title="Set a value" sub="JSON is parsed; anything else is stored as a string">
              <div className="g-row">
                <Field label="Key"><input className="g-input g-input--sm" value={key} onChange={e => setKey(e.target.value)} placeholder="key" /></Field>
                <Field label="Value"><input className="g-input g-input--lg" value={value} onChange={e => setValue(e.target.value)} placeholder='{"any":"JSON"} or plain text' /></Field>
                <button className="g-btn g-btn--primary" onClick={save} disabled={!key.trim()}>Set</button>
              </div>
            </Card>

            {entries.length === 0 ? (
              <EmptyState icon="🗄️" title="Store is empty" body="Nothing has been written to the key-value store yet. Set a value above, or let Goga write one while he works." />
            ) : (
              <Card title={`${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`}>
                {entries.map(e => (
                  <div key={e.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0', borderTop: '1px solid var(--border)' }}>
                    <span className="g-mono" style={{ width: 200, flexShrink: 0, fontWeight: 600 }}>{e.key}</span>
                    <span className="g-caption" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {JSON.stringify(e.value)}
                    </span>
                    <button className="g-btn g-btn--ghost g-btn--sm" onClick={() => delEntry(e.key)} aria-label={`Delete ${e.key}`}>✕</button>
                  </div>
                ))}
              </Card>
            )}
          </>
        )}

      </div>
    </div>
  )
}

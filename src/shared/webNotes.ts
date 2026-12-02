// Shared shape of the verified-note policy, so the renderer can show it without importing main.
// The main-process type lives in services/webLearning.ts; this mirrors it for the IPC boundary.

export type NoteStatus = 'verified' | 'unverified' | 'conflicting'

export interface NoteSource {
  url: string
  host: string
  retrievedAt: string
  excerpt: string
  title?: string
  citedUrls?: string[]
}

export interface NotePosition { text: string; sources: NoteSource[] }

/** What the Memory page shows for one saved web note. */
export interface WebNoteView {
  id: number
  topic: string
  claim: string
  status: NoteStatus
  sourceCount: number
  sources: NoteSource[]
  positions?: NotePosition[]
  createdAt: string
  ageDays: number
  stale: boolean
}

/** The policy as the page states it, so the rules are visible, not buried in code. */
export interface WebNotePolicy {
  verified: string
  unverified: string
  conflicting: string
  acting: string
  stale: string
  killSwitch: boolean
  maxPerHour: number
  savedLastHour: number
}

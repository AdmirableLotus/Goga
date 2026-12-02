import type { IpcMain } from 'electron'
import { webLearn, ageDays, describeNote } from '../services/webLearning'
import { SettingsService } from '../services/settings'
import type { WebNoteView, WebNotePolicy } from '../../shared/webNotes'

/**
 * The Memory page's read of the verified-note store. Listing and forgetting are the review side of
 * the policy: what was saved, whether it is verified, how old it is, and the ability to remove it.
 * Nothing here turns saving on or off — that is the Settings kill switch.
 */
export function registerWebNotesHandlers(ipcMain: IpcMain) {
  ipcMain.handle('webNotes:list', async (): Promise<WebNoteView[]> => {
    const wl = webLearn(); if (!wl) return []
    return wl.list().map(n => ({
      id: n.id, topic: n.topic, claim: n.claim, status: n.status,
      sourceCount: new Set(n.sources.map(s => s.host).filter(Boolean)).size,
      sources: n.sources, positions: n.positions, createdAt: n.createdAt,
      ageDays: ageDays(n.createdAt), stale: !!n.stale,
    }))
  })

  ipcMain.handle('webNotes:forget', async (_e, arg: { id: number } | { topic: string }) => {
    const wl = webLearn(); if (!wl) return { removed: 0 }
    if (arg && typeof (arg as { id: number }).id === 'number') return { removed: wl.forget((arg as { id: number }).id) ? 1 : 0 }
    if (arg && typeof (arg as { topic: string }).topic === 'string') return { removed: wl.forget({ topic: (arg as { topic: string }).topic }) }
    return { removed: 0 }
  })

  ipcMain.handle('webNotes:recheck', async () => {
    const wl = webLearn(); if (!wl) return { checked: 0, stale: 0 }
    return wl.recheck()
  })

  ipcMain.handle('webNotes:policy', async (): Promise<WebNotePolicy> => {
    const s = SettingsService.getInstance().get()
    const wl = webLearn()
    return {
      verified: 'Two or more independent sources (different hosts) that agree on the same claim, each with the exact excerpt it rests on.',
      unverified: 'One source, or a page whose excerpt could not be found on it. Usable when answering, always labelled.',
      conflicting: 'Independent sources state different values. Both sides are kept and shown; neither is picked and they are never averaged.',
      acting: 'Anything that acts — a tool argument, a command, a change — may use only a verified, current note. An unverified or conflicting note is refused there.',
      stale: 'A note whose sources no longer resolve is kept on record and marked stale, never deleted on its own.',
      killSwitch: (s.webLearnEnabled ?? true) && (s.webLearnSavesEnabled ?? true),
      maxPerHour: s.webLearnMaxSavesPerHour ?? 20,
      savedLastHour: wl?.savesLastHour() ?? 0,
    }
  })
}

export { describeNote }

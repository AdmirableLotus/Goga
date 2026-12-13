import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

/**
 * CP-036 P1 — scheduled-task onTaskComplete branches on result.status before sending to Telegram.
 *
 * The same class of defect as CP-035 P1 (interactive Telegram path), but in startScheduledTasks:
 * the onTaskComplete callback was calling messageOwnerOnPhone(result.reply) unconditionally,
 * so a cancelled or errored scheduled task would send its partial reply to Telegram as if it
 * had succeeded. The fix branches on result.status before calling messageOwnerOnPhone.
 */

describe('CP-036 P1: scheduled-task onTaskComplete status branching', () => {
  it('index.ts scheduled-task onTaskComplete branches on result.status before messageOwnerOnPhone', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'index.ts'), 'utf8'
    )
    // The old (broken) form: messageOwnerOnPhone(`⏰ ... ${result.reply}`) unconditionally.
    // The fixed form must check result.status before calling messageOwnerOnPhone.
    expect(src).not.toMatch(
      /messageOwnerOnPhone\(`[^`]*result\.reply[^`]*`\)\s*\n\s*finish\(result\.status === 'success'/
    )
    // The fix must branch on result.status before the phone message.
    expect(src).toMatch(/result\.status === 'success'[\s\S]{0,600}messageOwnerOnPhone/)
    // Cancelled and error branches must be present.
    expect(src).toMatch(/result\.status === 'cancelled'[\s\S]{0,200}task stopped/)
    expect(src).toMatch(/could not complete/)
  })
})

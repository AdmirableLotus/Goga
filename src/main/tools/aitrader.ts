import { ToolRegistry } from './registry'
import { webLearn } from '../services/webLearning'
import { aiTrader, journalReport, readAndRecord } from '../services/aitrader/service'
import { SignalJournalStore, journalSignals, outcomeFromPrices } from '../services/aitrader/platform'
import { summarise, describeEntry, pastHorizon } from '../services/aitrader/signalLedger'
import { marketData } from '../services/trading/desk'

const reg = ToolRegistry.getInstance()

/**
 * Reading AI-Trader and keeping the comparison journal.
 *
 * Two read-only tools and one optional measurement, all low risk:
 *   - `aitrader.read` fetches the public feed and files each directional call as an unverified note,
 *   - `aitrader.journal` shows the record and what it can and cannot conclude,
 *   - `aitrader.check` fills in what happened later, using a price Goga fetches itself.
 *
 * There is deliberately no tool that publishes, follows, joins a challenge or places an order. The
 * platform's write endpoints all need an agent token, and this integration does not have one and
 * does not ask for one to read.
 */

const failure = (err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) })

reg.register({
  name: 'aitrader.read',
  description: 'Read the public AI-Trader (ai4trade.ai) signal feed, read-only and with no sign-in. Each post that calls a direction on an instrument is filed in the comparison journal and also saved as an UNVERIFIED web note, so nothing that acts can use it. Nothing is published, followed or ordered.',
  parameters: {
    type: 'object',
    properties: { limit: { type: 'number', description: 'How many feed posts to read (default 20, max 50).' } },
  },
  riskLevel: 'low', reversible: true, category: 'web',
}, async p => {
  try {
    const deps = aiTrader()
    if (!deps) return { success: false, error: 'the AI-Trader reader is not running' }
    const out = await readAndRecord({ ...deps, notes: () => webLearn() }, Number(p.limit) || 20)
    if (out.journalProblem) {
      return {
        success: false,
        error: `I read the feed, but the AI-Trader journal could not be read (${out.journalProblem}), so nothing was recorded. The journal has not been changed.`,
      }
    }
    if (out.read.problem) {
      return {
        success: false,
        error: `I could not read the AI-Trader feed: ${out.read.problem}. Nothing was recorded or changed. `
          + 'This is a read failure — it does not mean the platform has no signals.',
      }
    }
    const lines = [
      `Read ${out.read.posts.length} post(s) from the AI-Trader feed at ${out.read.fetchedAt.slice(0, 16).replace('T', ' ')}.`,
      `${out.recorded.length} made a directional call and are now in the journal and saved as unverified notes; ${out.skipped} carried no direction or no symbol, so there is nothing to measure.`,
    ]
    if (out.noteBlocked) lines.push(`The notes were not saved: ${out.noteBlocked}. The journal still holds the record.`)
    if (out.recorded.length) lines.push('', ...out.recorded.slice(0, 8).map((s, i) => describeEntry(s, i + 1)))
    lines.push('', 'These are other agents\' calls, on record only. They are unverified notes: nothing that acts may use one, and no order can be placed from them.')
    return { success: true, data: lines.join('\n') }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'aitrader.journal',
  description: 'The AI-Trader comparison journal: what other agents claimed, when it was read, the platform\'s own stated record for that agent, and what actually happened later where it was measured. Says "not enough records to tell" when the sample is too small. Read-only.',
  parameters: {
    type: 'object',
    properties: { limit: { type: 'number', description: 'How many recent entries to show (default 12).' } },
  },
  riskLevel: 'low', reversible: true, category: 'memory',
}, async p => {
  const deps = aiTrader()
  if (!deps) return { success: false, error: 'the AI-Trader journal is not running' }
  // A journal that cannot be read is reported by name, never shown as empty.
  const probe = new SignalJournalStore(deps.journalFile).readResult()
  if (!probe.ok) {
    return {
      success: false,
      error: `I could not read the AI-Trader journal: ${probe.problem}. It has not been changed. If it was cut short by a crash, it needs looking at before anything new is written to it.`,
    }
  }
  const text = journalReport(deps, Number(p.limit) || 12)
  const sum = summarise(journalSignals(new SignalJournalStore(deps.journalFile)))
  const tally = sum.agents.length
    ? '\n\nPer agent: ' + sum.agents.map(a => `${a.agentName} — ${a.signals} read, ${a.resolved} settled, ${a.heldUp} for, ${a.failed} against (${a.verdict})`).join('; ')
    : ''
  return { success: true, data: text + tally }
})

reg.register({
  name: 'aitrader.check',
  description: 'Check what happened to the platform signals still waiting: fetches the current price of each instrument itself, compares it with the price at the time of the call, and records the result. Pure measurement — it never acts on a signal and never places an order.',
  parameters: {
    type: 'object',
    properties: { limit: { type: 'number', description: 'How many pending signals to check (default 5).' } },
  },
  riskLevel: 'low', reversible: true, category: 'memory',
}, async p => {
  try {
    const deps = aiTrader()
    if (!deps) return { success: false, error: 'the AI-Trader journal is not running' }
    const store = new SignalJournalStore(deps.journalFile)

    // Records past the measurement horizon are settled first, so they stop being retried.
    let settled = 0
    try { settled = store.settleExpired().length } catch (err) {
      return { success: false, error: `the AI-Trader journal could not be read, so nothing was settled or measured (${err instanceof Error ? err.message : String(err)})` }
    }

    let pending: ReturnType<typeof store.pending>
    try { pending = store.pending().slice(0, Math.max(1, Math.min(Number(p.limit) || 5, 20))) } catch (err) {
      return { success: false, error: `the AI-Trader journal could not be read (${err instanceof Error ? err.message : String(err)}). Nothing was changed.` }
    }
    if (!pending.length) {
      return {
        success: true,
        data: (`No platform signals are waiting on a later price right now.`
          + (settled ? ` ${settled} call(s) passed the measurement horizon and are now settled as unmeasurable.` : '')),
      }
    }
    const lines: string[] = []
    for (const sig of pending) {
      // The price at the call is whatever the platform itself stated. When it stated none there is
      // nothing to measure from, and that is permanent — recorded honestly, never guessed at.
      let priceAtCheck: number | null = null
      let priceNote = ''
      let unavailable: 'pending' | 'permanent' = 'pending'
      try {
        const q = await marketData().quote(sig.symbol)
        priceAtCheck = q.price
        priceNote = `${q.symbol} is ${q.price} now (${q.source})`
      } catch (err) {
        // A fetch failure, a rate limit or a closed market is TEMPORARY: the record stays pending
        // and is measured on a later run. It is never recorded as a zero, a win, or a loss.
        unavailable = 'pending'
        priceNote = `no price could be read for ${sig.symbol} right now (${err instanceof Error ? err.message : String(err)}); this is recorded as retryable, not as a result`
      }
      const priceAtSignal = sig.entryPrice
      const outcome = priceAtSignal === null || priceAtCheck === null
        ? outcomeFromPrices(sig, priceAtSignal, priceAtCheck, new Date().toISOString(), unavailable)
        : outcomeFromPrices(sig, priceAtSignal, priceAtCheck)
      // Recorded as a REVISION beside the original, never written over it. A retryable failure is
      // recorded too, so the record says what happened and that it will be tried again.
      store.recordOutcome(sig.id, outcome)
      const tag = outcome.kind === 'measured' ? '' : ` [${outcome.reason}]`
      lines.push(`${sig.agentName} ${sig.side} ${sig.symbol}: ${priceNote}. ${outcome.why}${tag}`)
    }
    if (settled) lines.push(`\n${settled} call(s) passed the measurement horizon and are now settled as unmeasurable; they will not be retried.`)
    lines.push('', 'Measurement only. None of this can cause an order, and a call that was right is not evidence of a method. The original records are unchanged; each measurement is kept as a revision beside them.')
    return { success: true, data: lines.join('\n') }
  } catch (err) { return failure(err) }
})

export { journalReport }

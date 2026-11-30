import { ToolRegistry } from './registry'
import { marketData, paperTrading } from '../services/trading/desk'
import { STRATEGIES, backtest, backtestReport, chartSummary, type Strategy } from '../services/trading/indicators'
import { TIMEFRAMES, timeframe, instrument } from '../services/trading/marketData'
import { tradePlan } from '../services/trading/tradePlan'
import { tradingLimits } from '../services/trading/desk'
import { broker } from '../services/broker/service'

const reg = ToolRegistry.getInstance()
const failure = (err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) })
const symbolParam = { type: 'string' as const, description: 'Stock/ETF like "AAPL", crypto like "BTC/USD", forex like "EUR/USD".' }
const timeframeParam = { type: 'string' as const, enum: [...TIMEFRAMES], description: 'Bar size (default 1Day). Forex is daily only.' }

reg.register({
  name: 'trading.quote',
  description: 'The current real price of a stock, ETF, crypto or forex pair, with the day\'s change.',
  parameters: { type: 'object', properties: { symbol: symbolParam }, required: ['symbol'] },
  riskLevel: 'low', reversible: true, category: 'web',
}, async p => {
  try {
    const q = await marketData().quote(String(p.symbol))
    return { success: true, data: `${q.symbol}: ${q.price}${q.bid && q.ask ? ` (bid ${q.bid} / ask ${q.ask})` : ''}${q.dayChangePct !== undefined ? `, ${q.dayChangePct >= 0 ? '+' : ''}${q.dayChangePct.toFixed(2)}% today` : ''} — ${q.source}, ${q.time}` }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.analyze',
  description: 'Read a chart from real price history: trend, moving averages, RSI, MACD, Bollinger bands, typical move (ATR) and where a sensible stop would sit. Use this for any question about a symbol\'s chart.',
  parameters: { type: 'object', properties: { symbol: symbolParam, timeframe: timeframeParam }, required: ['symbol'] },
  riskLevel: 'low', reversible: true, category: 'web',
}, async p => {
  try {
    const { inst, tf, bars } = await marketData().bars(String(p.symbol), timeframe(p.timeframe))
    return { success: true, data: chartSummary(inst.symbol, bars, tf) }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.plan',
  description: 'Build a trade PLAN for a practice trade — no order is placed and nothing is prepared. Returns entry (current price), an ATR-based stop, 1R/2R/3R targets, a position size for the chosen risk, and reward-to-risk. If the user named a share quantity, pass it as qty and the plan uses that size instead of the risk-sized one. To act on the plan, prepare it with trading.order (which only creates an intent held for approval).',
  parameters: {
    type: 'object',
    properties: {
      symbol: symbolParam,
      side: { type: 'string', enum: ['buy', 'sell'], description: 'buy (long) or sell (short).' },
      qty: { type: 'number', description: 'The share quantity the user asked for. Omit to use risk-based sizing.' },
      riskPct: { type: 'number', description: 'Percent of account to risk if the stop is hit (default 1, max 5).' },
      timeframe: timeframeParam,
    },
    required: ['symbol', 'side'],
  },
  riskLevel: 'low', reversible: true, category: 'web',
}, async p => {
  try {
    const { inst, tf, bars } = await marketData().bars(String(p.symbol), timeframe(p.timeframe))
    let equity = 100000
    try { const accts = await paperTrading().accounts(); if (accts[0]?.equity) equity = accts[0].equity } catch { /* keys may be missing; use the default practice equity */ }
    const limits = tradingLimits()
    const plan = tradePlan(inst.symbol, bars, p.side === 'sell' ? 'sell' : 'buy', {
      equity, riskPct: Number(p.riskPct) || undefined, maxPositionPct: limits.maxPositionPct,
      qty: p.qty === undefined || p.qty === null ? null : Number(p.qty),
    })
    return { success: true, data: plan }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.practice',
  description: 'Practice and learn: backtest every strategy on real history for a watchlist and report which beat buy-and-hold, with win rates — so you see what actually had an edge. No orders placed.',
  parameters: {
    type: 'object',
    properties: {
      symbols: { type: 'array', description: 'Optional watchlist, e.g. ["AAPL","BTC/USD"]. Defaults to a mix of stocks, crypto and forex.' },
      timeframe: timeframeParam,
    },
  },
  riskLevel: 'low', reversible: true, category: 'web',
}, async p => {
  const symbols = Array.isArray(p.symbols) && p.symbols.length ? (p.symbols as unknown[]).map(String).slice(0, 12) : ['SPY', 'AAPL', 'NVDA', 'BTC/USD', 'ETH/USD', 'EUR/USD']
  const tf = timeframe(p.timeframe)
  const strategies: Strategy[] = ['sma-cross', 'rsi-reversion', 'breakout']
  const lines: string[] = []
  let wins = 0, tested = 0
  for (const sym of symbols) {
    try {
      const { inst, bars } = await marketData().bars(sym, tf)
      const bh = backtest(bars, 'buy-and-hold').totalReturn
      const best = strategies.map(s => backtest(bars, s)).filter(r => r.trades > 0).sort((a, b) => b.totalReturn - a.totalReturn)[0]
      tested++
      if (!best) { lines.push(`${inst.symbol}: no strategy traded on this history`); continue }
      const beats = best.totalReturn > bh
      if (beats) wins++
      lines.push(`${inst.symbol}: best is ${best.strategy} → ${(best.totalReturn * 100).toFixed(1)}% (${best.trades} trades, ${(best.winRate * 100).toFixed(0)}% win) vs buy&hold ${(bh * 100).toFixed(1)}% — ${beats ? 'BEATS hold' : 'loses to hold'}`)
    } catch (err) { lines.push(`${sym}: ${err instanceof Error ? err.message : String(err)}`) }
  }
  const readable = `Trading practice — backtests on real ${tf} history, fees included:\n\n${lines.join('\n')}\n\n${wins}/${tested} symbols had a rule that beat buy-and-hold. This is history, not a prediction — study a promising one with "backtest <strategy> on <symbol>", then plan a trade with "plan a buy on <symbol>".`
  return { success: true, data: { readable } }
})

reg.register({
  name: 'trading.news',
  description: 'Latest market news headlines, for a symbol or the whole market.',
  parameters: { type: 'object', properties: { symbol: { type: 'string', description: 'Optional symbol, e.g. "NVDA" or "BTC/USD".' } } },
  riskLevel: 'low', reversible: true, category: 'web',
}, async p => {
  try {
    const news = await marketData().news(p.symbol ? String(p.symbol) : undefined)
    return { success: true, data: news.length ? news.map(n => `${n.time.slice(0, 16).replace('T', ' ')} ${n.source}: ${n.headline}${n.summary ? ` — ${n.summary}` : ''}`).join('\n') : 'No recent news.' }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.backtest',
  description: `Test how a strategy would have done on real history, fees included, compared with buy-and-hold. Strategies: ${Object.keys(STRATEGIES).join(', ')}.`,
  parameters: {
    type: 'object',
    properties: {
      symbol: symbolParam,
      strategy: { type: 'string', enum: Object.keys(STRATEGIES), description: 'The strategy.' },
      timeframe: timeframeParam,
      fast: { type: 'number', description: 'sma-cross fast average (default 20).' },
      slow: { type: 'number', description: 'sma-cross slow average (default 50).' },
    },
    required: ['symbol', 'strategy'],
  },
  riskLevel: 'low', reversible: true, category: 'web',
}, async p => {
  try {
    const strategy = String(p.strategy) as Strategy
    if (!(strategy in STRATEGIES)) throw new Error(`unknown strategy — use one of ${Object.keys(STRATEGIES).join(', ')}`)
    const { inst, tf, bars } = await marketData().bars(String(p.symbol), timeframe(p.timeframe))
    if (bars.length < 60) throw new Error(`only ${bars.length} bars of history — too few to test`)
    const fee = inst.market === 'crypto' ? 0.25 : inst.market === 'forex' ? 0.02 : 0.05
    const result = backtest(bars, strategy, { fast: Number(p.fast) || undefined, slow: Number(p.slow) || undefined, feePct: fee })
    return { success: true, data: backtestReport(inst.symbol, tf, result) }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.account',
  description: 'The practice accounts (fake money): value, cash, today\'s change, what is held with profit/loss, and open orders.',
  parameters: { type: 'object', properties: {} },
  riskLevel: 'low', reversible: true, category: 'web',
}, async () => {
  try {
    const views = await paperTrading().accounts()
    return { success: true, data: views.map(v => [
      `${v.name}: value $${v.equity.toFixed(2)}, cash $${v.cash.toFixed(2)}, today ${v.dayPnlPct >= 0 ? '+' : ''}${v.dayPnlPct.toFixed(2)}%`,
      ...v.positions.map(p => `  ${p.symbol}: ${p.qty} @ ${p.avgPrice.toFixed(4)} → ${p.price.toFixed(4)}, ${p.pnl >= 0 ? '+' : ''}$${p.pnl.toFixed(2)} (${p.pnlPct.toFixed(1)}%)${p.stop ? `, stop ${p.stop}` : ''}`),
      ...v.openOrders.map(o => `  open order ${o}`),
      v.positions.length ? '' : '  nothing held',
      ...(v.warnings ?? []).map(w => `  ⚠ ${w}`),
    ].filter(Boolean).join('\n')).join('\n') + (views.some(v => v.warnings?.length) ? '\n\nTo tidy up, say "cancel order" and the order id (the start of it is enough) for each one you don\'t want.' : '') }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.order',
  description: 'PREPARE a practice order for the Alpaca paper account and hold it for the user\'s approval. This never sends anything: it creates an intent with an id and returns the exact order (pair, side, size, prices). The user must then approve that exact intent with broker.approveIntent, and only then does broker.sendOrder send it once. Buying to open needs a stop price and stays within the risk limits. Always give the reason, for the journal.',
  parameters: {
    type: 'object',
    properties: {
      symbol: symbolParam,
      side: { type: 'string', enum: ['buy', 'sell'], description: 'buy or sell.' },
      qty: { type: 'number', description: 'Shares, coins or currency units.' },
      notional: { type: 'number', description: 'Or a dollar amount instead of qty.' },
      type: { type: 'string', enum: ['market', 'limit'], description: 'market (default) or limit.' },
      limitPrice: { type: 'number', description: 'For a limit order.' },
      stopPrice: { type: 'number', description: 'Where to get out if wrong (needed to buy).' },
      takeProfit: { type: 'number', description: 'Optional target to sell at.' },
      reason: { type: 'string', description: 'Why this trade: the setup, and what would prove it wrong.' },
    },
    required: ['symbol', 'side', 'reason'],
  },
  riskLevel: 'medium', reversible: true, category: 'web',
}, async p => {
  try {
    const num = (v: unknown) => v === undefined || v === null || v === '' ? undefined : Number(v)
    const inst = instrument(String(p.symbol))
    if (inst.market === 'forex') {
      // The forex practice ledger has no approval path from chat, and an order that fills with
      // no press is exactly what this route must not do. Say so instead of filling it.
      return { success: false, error: `${inst.symbol} is a practice forex pair, which fills from the local ledger with no approval step. I will not place it from chat — say "close ${inst.symbol}" to exit one you already hold.` }
    }
    const intent = await broker().prepareOrder({
      mode: 'paper',
      symbol: inst.symbol,
      side: p.side === 'sell' ? 'sell' : 'buy',
      qty: num(p.qty) ?? null,
      notional: num(p.notional) ?? null,
      orderType: p.type === 'limit' ? 'limit' : 'market',
      limitPrice: num(p.limitPrice) ?? null,
      stopPrice: num(p.stopPrice) ?? null,
      takeProfit: num(p.takeProfit) ?? null,
      reason: String(p.reason ?? ''),
    })
    return {
      success: true,
      data: `Order prepared for you to approve — NOTHING has been sent (intent ${intent.id}, expires ${intent.expiresAt}).\n`
        + `${intent.confirmation}\n`
        + `To place it: approve intent ${intent.id} (Trading page, or broker.approveIntent with intentId "${intent.id}"), then send it once with broker.sendOrder. If you do not approve it, nothing happens and it expires.`,
    }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.cancel',
  description: 'Cancel an open practice order by its id (from trading.account).',
  parameters: { type: 'object', properties: { orderId: { type: 'string', description: 'The order id.' } }, required: ['orderId'] },
  riskLevel: 'medium', reversible: false, category: 'web',
}, async p => {
  try { return { success: true, data: await paperTrading().cancel(String(p.orderId)) } } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.close',
  description: 'PREPARE closing a PRACTICE position completely — sell everything held of one symbol — and hold it for the user\'s approval. This never sends anything: it creates a sell intent for the held quantity and returns its id and confirmation. The user approves that exact intent, then broker.sendOrder sends it once.',
  parameters: {
    type: 'object',
    properties: {
      symbol: symbolParam,
      reason: { type: 'string', description: 'Why close now — for the journal.' },
    },
    required: ['symbol'],
  },
  riskLevel: 'medium', reversible: true, category: 'web',
}, async p => {
  try {
    const inst = instrument(String(p.symbol))
    if (inst.market === 'forex') {
      return { success: false, error: `${inst.symbol} is a practice forex pair in the local ledger, which has no approval step. I will not close it from chat — clear it in Goga → Practice.` }
    }
    const snap = await broker().snapshot('paper')
    if (snap.error && !snap.account) return { success: false, error: snap.error }
    const held = snap.positions.find(x => x.symbol.replace('/', '') === inst.symbol.replace('/', ''))
    if (!held) return { success: false, error: `no ${inst.symbol} position is held in the paper account` }
    const reason = String(p.reason ?? '').trim() || `Closing the whole ${inst.symbol} position at the user's request.`
    const intent = await broker().prepareOrder({
      mode: 'paper', symbol: inst.symbol, side: 'sell', qty: Math.abs(held.qty), orderType: 'market', reason,
    })
    return {
      success: true,
      data: `Closing ${inst.symbol} prepared for you to approve — NOTHING has been sent (intent ${intent.id}, expires ${intent.expiresAt}).\n`
        + `${intent.confirmation}\n`
        + `Its stop and target orders stay in place until you approve and send, so approving this is the moment to check them on the Trading page.`,
    }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.clock',
  description: 'Whether the US stock market is open right now. (Crypto trades 24/7; practice forex uses the daily ECB rate.)',
  parameters: { type: 'object', properties: {} },
  riskLevel: 'low', reversible: true, category: 'web',
}, async () => {
  try {
    const open = await paperTrading().stockMarketOpen()
    return { success: true, data: `The US stock market is ${open ? 'open' : 'closed'} right now. Crypto trades 24/7; practice forex uses the daily ECB rate.` }
  } catch (err) { return failure(err) }
})

reg.register({
  name: 'trading.journal',
  description: 'The trading journal: recent practice trades with their reasons, stops and targets — for reviewing what worked and what to learn.',
  parameters: { type: 'object', properties: { limit: { type: 'number', description: 'How many recent trades (default 20).' } } },
  riskLevel: 'low', reversible: true, category: 'memory',
}, async p => {
  const entries = paperTrading().journal(Number(p.limit) || 20)
  return { success: true, data: entries.length ? entries.map(e => `${e.time.slice(0, 16).replace('T', ' ')} ${e.side} ${e.qty} ${e.symbol} @ ${e.price}${e.stop ? ` stop ${e.stop}` : ''}${e.target ? ` target ${e.target}` : ''} (${e.status}) — ${e.reason}`).join('\n') : 'No trades in the journal yet.' }
})

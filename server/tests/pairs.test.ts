import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../db.js';
import { setContextFactory, getContext } from '../engine/context.js';
import { submitTracked } from '../agents/execution.js';
import { reviewPositions } from '../agents/portfolio.js';
import { buildRiskState } from '../engine/orchestrator.js';
import { createTrade, getTrade } from '../engine/trades.js';
import { reconcile } from '../engine/reconcile.js';
import { AiBudget } from '../ai/openai.js';
import { MockBroker, MockData } from './mockBroker.js';
import { freshDb } from './setup.js';
import type { Bar } from '../broker/types.js';
import { runBacktest } from '../engine/backtester.js';
import { barsForTemplate, latestExitSignal, latestSignal, pairSeries, sanitizeParams, TEMPLATES } from '../engine/strategies.js';
import { PARTNER, PAIR_SYMBOLS } from '../agents/universe.js';

const day = (i: number) => new Date(Date.UTC(2019, 0, 1) + i * 86_400_000).toISOString();

/** Two stocks driven by a shared random walk; `a` periodically lags `b` by ~6% for a few days, then catches up. */
function pair(n: number, seed = 1) {
  let r = seed;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) - 0.5;
  const a: Bar[] = [];
  const b: Bar[] = [];
  let f = 100;
  for (let i = 0; i < n; i++) {
    f *= 1 + rnd() * 0.02 + 0.0003;
    const phase = i % 60;
    const lag = phase >= 40 && phase < 46 ? 1 - 0.06 * Math.min(1, (phase - 39) / 2) : 1;
    const ca = f * lag * (1 + rnd() * 0.004);
    const cb = f * (1 + rnd() * 0.004);
    a.push({ t: day(i), o: ca, h: ca * 1.01, l: ca * 0.99, c: ca, v: 5e6 });
    b.push({ t: day(i), o: cb, h: cb * 1.01, l: cb * 0.99, c: cb, v: 5e6 });
  }
  return { a, b };
}

const P = sanitizeParams('pairs_reversion', { lookback: 30, zEntry: 2, zExit: 0.5, minCorr: 0.3, stopAtr: 3, targetAtr: 8, maxHoldDays: 15 });
const params = P.ok ? P.params : {};

describe('pairs reversion (long-only)', () => {
  it('has fixed pairs with one partner each, all in the trading universe', () => {
    expect(PARTNER.KO).toBe('PEP');
    expect(PARTNER.PEP).toBe('KO');
    expect(new Set(PAIR_SYMBOLS).size).toBe(PAIR_SYMBOLS.length);
    expect(TEMPLATES.pairs_reversion.universe).toEqual(PAIR_SYMBOLS);
  });

  it('signals when a stock falls far behind its partner, and exits when the gap closes', () => {
    const { a, b } = pair(300);
    const { z } = pairSeries(a, b, 30);
    const sig = TEMPLATES.pairs_reversion.signals(a, params, b);
    const ex = TEMPLATES.pairs_reversion.exitSignals!(a, params, b);
    const first = sig.findIndex(Boolean);
    expect(first).toBeGreaterThan(0);
    expect(z[first]!).toBeLessThanOrEqual(-2);
    expect(ex.slice(first + 1).some(Boolean)).toBe(true);
    // never signals on the partner side of the same gap
    expect(TEMPLATES.pairs_reversion.signals(b, params, a).some((s, i) => s && sig[i])).toBe(false);
  });

  it('needs same-day partner data, and never trades without it', () => {
    const { a, b } = pair(300);
    expect(latestSignal('pairs_reversion', params, a).signal).toBe(false);
    expect(latestSignal('pairs_reversion', params, a, b.slice(0, -1)).signal).toBe(false);
    expect(latestExitSignal('pairs_reversion', params, a, b.slice(0, -1))).toBeNull();
    expect(latestExitSignal('trend_pullback', params, a)).toBeNull();
  });

  it('backtests only pair stocks, entering next open and exiting on the gap-closed signal', () => {
    const { a, b } = pair(900);
    const { a: x } = pair(900, 7);
    const r = runBacktest('pairs_reversion', params, { KO: a, PEP: b, AAPL: x }, { slippageBps: 5, commissionPerShare: 0, secFeeRate: 0 });
    expect(r.symbols.sort()).toEqual(['KO', 'PEP']);
    const trades = [...r.sampleTrades];
    expect(r.inSample.trades + r.outSample.trades).toBeGreaterThan(5);
    expect(trades.some((t) => t.reason === 'signal')).toBe(true);
    expect(trades.every((t) => t.symbol === 'KO')).toBe(true); // KO is the one that lags
    expect(r.outSample.avgReturnPct).toBeGreaterThan(0);
  });

  it('other templates keep using the fixed 30-stock basket', () => {
    const bars = { AAPL: [], KO: [], PEP: [], V: [] } as Record<string, Bar[]>;
    expect(Object.keys(barsForTemplate('trend_pullback', bars)).sort()).toEqual(['AAPL', 'KO']);
    expect(Object.keys(barsForTemplate('pairs_reversion', bars)).sort()).toEqual(['KO', 'PEP', 'V']);
  });
});

describe('pairs exit in live trading (Portfolio Manager)', () => {
  beforeEach(() => freshDb());

  it('sells when the gap to the partner has closed, and holds while it is still open', async () => {
    const { a, b } = pair(300);
    // Find a day inside a gap (exit rule false) and a day after it closed (exit rule true).
    const ex = TEMPLATES.pairs_reversion.exitSignals!(a, params, b);
    const sig = TEMPLATES.pairs_reversion.signals(a, params, b);
    const entryDay = sig.findIndex(Boolean);
    const closedDay = ex.findIndex((v, i) => i > entryDay && v);
    expect(ex[entryDay]).toBe(false);

    getDb().prepare("INSERT INTO strategies(id, mode, name, template, params, status, created_by, created_at) VALUES ('sp','paper','Pairs','pairs_reversion',?, 'deployed','test',datetime('now'))").run(JSON.stringify(params));
    const broker = new MockBroker('paper');
    const data: Record<string, Bar[]> = { KO: a.slice(0, entryDay + 1), PEP: b.slice(0, entryDay + 1) };
    setContextFactory((m) => ({ mode: m, broker, data: new MockData(data) }));
    const ctx = getContext('paper')!;
    const tradeId = createTrade({ mode: 'paper', symbol: 'KO', strategyId: 'sp', qty: 5, plannedEntry: 100, stop: 80, target: 140, maxHoldDays: 30, reasoning: 't', researchId: null, cycleId: null });
    const r = await submitTracked(ctx, null, { symbol: 'KO', side: 'buy', qty: 5, type: 'market', timeInForce: 'gtc', bracket: { stopLoss: 80, takeProfit: 140 } }, { purpose: 'entry', tradeId, key: tradeId });
    if (r.status !== 'submitted') throw new Error('not submitted');
    broker.fillEntry(r.order.id, 100);
    await reconcile(ctx, null);
    const review = async () => reviewPositions(ctx, 'c', await buildRiskState(ctx, broker.account, broker.positions), { aiReview: false, budget: new AiBudget(0), marketOpen: true });

    // Mock data drops the last bar as "today's" only if dated today; these are historical, so all count as completed.
    expect((await review()).exits).toBe(0);
    data.KO = a.slice(0, closedDay + 1);
    data.PEP = b.slice(0, closedDay + 1);
    expect((await review()).exits).toBe(1);
    expect(broker.submitCalls.some((c) => c.symbol === 'KO' && c.side === 'sell')).toBe(true);
    expect(getTrade('paper', tradeId)!.status).not.toBe('closed'); // closes once the sell fills
  });
});

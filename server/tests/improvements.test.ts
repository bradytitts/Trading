import { beforeEach, describe, expect, it } from 'vitest';
import type { Bar } from '../broker/types.js';
import { evaluateStrategy, runBacktest, trailingStop } from '../engine/backtester.js';
import { returnCorrelation } from '../engine/indicators.js';
import { sanitizeParams } from '../engine/strategies.js';
import { setContextFactory, getContext } from '../engine/context.js';
import { submitTracked } from '../agents/execution.js';
import { reviewPositions } from '../agents/portfolio.js';
import { buildRiskState } from '../engine/orchestrator.js';
import { createTrade, getTrade } from '../engine/trades.js';
import { reconcile } from '../engine/reconcile.js';
import { AiBudget } from '../ai/openai.js';
import { MockBroker, MockData, makeBars } from './mockBroker.js';
import { freshDb } from './setup.js';

const costs = { slippageBps: 5, commissionPerShare: 0, secFeeRate: 0 };
const sanitize = (t: string) => (raw: Record<string, number>) => {
  const r = sanitizeParams(t, raw);
  return r.ok ? r.params : null;
};

function day(i: number) {
  return new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString();
}

describe('trailing stop', () => {
  it('locks in gains in the backtest instead of giving them back', () => {
    // Flat history, then: signal bar, a strong rally of ~3R, then a slow fade far below entry.
    const bars: Bar[] = [];
    for (let i = 0; i < 300; i++) bars.push({ t: day(i), o: 100, h: 101, l: 99, c: 100 + (i % 2 ? 0.3 : -0.3), v: 1e6 });
    const n = bars.length;
    let px = 100;
    for (let k = 0; k < 8; k++) { const c = px + 1.5; bars.push({ t: day(n + k), o: px, h: c + 0.2, l: px - 0.2, c, v: 1e6 }); px = c; }
    for (let k = 8; k < 40; k++) { const c = px - 0.8; bars.push({ t: day(n + k), o: px, h: px + 0.1, l: c - 0.1, c, v: 1e6 }); px = c; }
    // ma_cross-free check: run a breakout-style signal manually through runBacktest with a template that fires
    // on the first rally bar: momentum with tiny thresholds.
    const params = { rocLen: 20, rocMin: 0.03, trendSma: 50, rsiMax: 85, stopAtr: 2, targetAtr: 8, maxHoldDays: 40 };
    const r = runBacktest('momentum', params, { AAA: bars }, costs, 0.3);
    const all = [...r.sampleTrades];
    const t = all.find((x) => x.reason === 'trail');
    expect(t, JSON.stringify(all)).toBeDefined();
    expect(t!.ret).toBeGreaterThan(0); // exited with a profit despite the later collapse
  });

  it('trailing rule: stop sits 1R below the high-water mark', () => {
    expect(trailingStop(120, 5)).toBe(115);
  });
});

describe('robustness checks', () => {
  it('reports period consistency and parameter-neighbour results', () => {
    const bars = { A: makeBars(900, 50, 150, false, 0.03), B: makeBars(900, 40, 90, false, 0.025), C: makeBars(900, 60, 160, false, 0.035) };
    const params = { trendSma: 50, rsiLen: 2, rsiEntry: 30, stopAtr: 2, targetAtr: 3, maxHoldDays: 10 };
    const r = evaluateStrategy('trend_pullback', params, bars, costs, sanitize('trend_pullback'));
    expect(r.robustness).toBeDefined();
    expect(r.robustness!.periods.length).toBe(3);
    expect(r.robustness!.neighbors.length).toBeGreaterThan(4);
    for (const nb of r.robustness!.neighbors) expect(nb.change).toMatch(/[+-]20%/);
    if (r.qualified) expect(r.robustness!.neighborPassRate).toBeGreaterThanOrEqual(0.6);
  });
});

describe('correlation filter', () => {
  it('measures return correlation by date', () => {
    const a = makeBars(120, 50, 80, false, 0.03);
    const same = a.map((b) => ({ ...b, c: b.c * 2 }));
    const inverse = a.map((b) => ({ ...b, c: 200 - b.c }));
    expect(returnCorrelation(a, same)!).toBeGreaterThan(0.99);
    expect(returnCorrelation(a, inverse)!).toBeLessThan(0);
    expect(returnCorrelation(a.slice(0, 10), same)).toBeNull();
  });
});

describe('live trailing stop (Portfolio Manager)', () => {
  beforeEach(() => freshDb());

  it('raises the broker stop as price rises and never lowers it', async () => {
    const b = new MockBroker('paper');
    setContextFactory((m) => ({ mode: m, broker: b, data: new MockData({}) }));
    const ctx = getContext('paper')!;
    const tradeId = createTrade({ mode: 'paper', symbol: 'AAPL', strategyId: null, qty: 5, plannedEntry: 100, stop: 95, target: 140, maxHoldDays: 30, reasoning: 't', researchId: null, cycleId: null });
    const r = await submitTracked(ctx, null, { symbol: 'AAPL', side: 'buy', qty: 5, type: 'market', timeInForce: 'gtc', bracket: { stopLoss: 95, takeProfit: 140 } }, { purpose: 'entry', tradeId, key: tradeId });
    if (r.status !== 'submitted') throw new Error('not submitted');
    b.fillEntry(r.order.id, 100);
    await reconcile(ctx, null);
    const stopLeg = () => b.orders[0].legs.find((l) => l.type === 'stop')!;
    const run = async (price: number) => {
      b.positions[0].currentPrice = price;
      b.positions[0].marketValue = price * 5;
      const rs = await buildRiskState(ctx, b.account, b.positions);
      await reviewPositions(ctx, 'c', rs, { aiReview: false, budget: new AiBudget(0), marketOpen: true });
    };
    await run(103); // < 1R: no change
    expect(stopLeg().stopPrice).toBe(95);
    await run(108); // up 1.6R -> stop 103
    expect(stopLeg().stopPrice).toBe(103);
    await run(104); // pullback: stop must NOT move down
    expect(stopLeg().stopPrice).toBe(103);
    await run(112); // new high -> stop 107
    expect(stopLeg().stopPrice).toBe(107);
    expect(getTrade('paper', tradeId)!.high_water).toBe(112);
  });
});

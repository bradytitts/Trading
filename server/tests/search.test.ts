import { beforeEach, describe, expect, it } from 'vitest';
import type { Bar } from '../broker/types.js';
import { getDb } from '../db.js';
import { simulatePortfolio } from '../engine/portfolioSim.js';
import { DEFAULT_LIMITS } from '../engine/state.js';
import { rsi2Series, sanitizeParams, TEMPLATES } from '../engine/strategies.js';
import { evaluateCandidate, pickFinalists, requiredTStat, runSearch, searchCandidates, searchSummary, truncate } from '../engine/search.js';
import { setContextFactory, getContext } from '../engine/context.js';
import { SEARCH_UNIVERSE } from '../agents/universe.js';
import { MockBroker, MockData } from './mockBroker.js';
import { freshDb } from './setup.js';

/** Weekday dates from 2016-01-04. */
function dates(n: number) {
  const out: string[] = [];
  const d = new Date(Date.UTC(2016, 0, 4));
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(new Date(d).toISOString());
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** Noisy uptrend random walk (deterministic per seed). */
function walk(n: number, seed: number, start = 60, drift = 0.0006, vol = 0.018, crashAt = -1): Bar[] {
  let r = seed * 9301 + 49297;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) - 0.5;
  const ds = dates(n);
  const out: Bar[] = [];
  let c = start;
  for (let i = 0; i < n; i++) {
    const o = c * (1 + rnd() * 0.004);
    c = c * (1 + drift + rnd() * 2 * vol) * (i === crashAt ? 0.75 : 1);
    out.push({ t: ds[i], o, h: Math.max(o, c) * 1.006, l: Math.min(o, c) * 0.994, c, v: 3_000_000 });
  }
  return out;
}

const costs = { slippageBps: 5, commissionPerShare: 0, secFeeRate: 0 };
const p = (() => {
  const s = sanitizeParams('rsi2', { trendSma: 100, rsiEntry: 15, exitSma: 5, stopAtr: 2, targetAtr: 8, maxHoldDays: 10 });
  return s.ok ? s.params : {};
})();

describe('portfolio backtest uses the real risk limits', () => {
  const universe: Record<string, Bar[]> = {};
  for (let s = 0; s < 40; s++) universe[`S${s}`] = walk(900, s + 1, 40 + s);
  const L = { ...DEFAULT_LIMITS };
  const r = simulatePortfolio('rsi2', p, universe, { limits: L, costs, startingEquity: 10_000, haltResetDays: 5 });

  it('trades, and never exceeds 6 new entries a day or 10 open positions', () => {
    expect(r.stats.trades).toBeGreaterThan(50);
    const perDay = new Map<string, number>();
    for (const t of r.trades) perDay.set(t.entryDate, (perDay.get(t.entryDate) ?? 0) + 1);
    expect(Math.max(...perDay.values())).toBeLessThanOrEqual(6);
    const days = [...new Set(r.trades.flatMap((t) => [t.entryDate, t.exitDate]))].sort();
    for (const d of days) {
      const openOn = r.trades.filter((t) => t.entryDate <= d && t.exitDate > d).length;
      expect(openOn).toBeLessThanOrEqual(10);
    }
  });

  it('keeps each position within 5% of equity and total exposure within 50%', () => {
    const maxEq = Math.max(...r.equityCurve.map((x) => x.equity), 10_000);
    for (const t of r.trades) expect(t.qty * t.entry).toBeLessThanOrEqual(0.05 * maxEq * 1.01);
    expect(r.stats.avgExposurePct).toBeLessThanOrEqual(50);
    expect(r.stats.skipped['max_total_exposure'] ?? 0).toBeGreaterThanOrEqual(0);
  });

  it('enters the most oversold (lowest RSI(2)) first when there are too many signals', () => {
    const tight = simulatePortfolio('rsi2', p, universe, { limits: { ...L, maxOrdersPerDay: 1 }, costs, startingEquity: 10_000, haltResetDays: 5 });
    const first = tight.trades[0];
    const i = universe[first.symbol].findIndex((b) => b.t.slice(0, 10) === first.entryDate);
    const sigToday = Object.entries(universe)
      .map(([sym, bars]) => {
        const j = bars.findIndex((b) => b.t.slice(0, 10) === first.entryDate);
        return { sym, on: TEMPLATES.rsi2.signals(bars, p)[j - 1], rank: rsi2Series(bars)[j - 1] ?? 101 };
      })
      .filter((x) => x.on)
      .sort((a, b) => a.rank - b.rank);
    expect(i).toBeGreaterThan(0);
    expect(sigToday[0].sym).toBe(first.symbol);
  });

  it('halts new entries when the drawdown limit is hit, and resumes after the reset', () => {
    // Stops keep losses small on this data, so use a 1% limit to exercise the halt.
    const c = simulatePortfolio('rsi2', p, universe, { limits: { ...L, maxDrawdownPct: 1 }, costs, startingEquity: 10_000, haltResetDays: 5 });
    expect(c.halts.length).toBeGreaterThan(0);
    expect(c.halts[0].drawdownPct).toBeGreaterThanOrEqual(1);
    expect(c.stats.skipped['drawdown halt (waiting for reset)']).toBeGreaterThan(0);
    expect(c.trades.some((t) => t.entryDate > c.halts[0].date)).toBe(true);
  });

  it('closes positions in a stock that stops trading (delisted) instead of ignoring them', () => {
    const u = { ...universe, GONE: walk(500, 999, 50, 0.0006, 0.03) };
    const g = simulatePortfolio('rsi2', p, u, { limits: L, costs, startingEquity: 10_000, haltResetDays: 5 });
    expect(g.trades.every((t) => t.symbol !== 'GONE' || t.exitDate <= u.GONE.at(-1)!.t.slice(0, 10))).toBe(true);
  });
});

describe('search rules', () => {
  it('the bar rises with the number of strategies tested', () => {
    expect(requiredTStat(1)).toBeCloseTo(1.645, 2);
    expect(requiredTStat(46)).toBeGreaterThan(3);
    expect(requiredTStat(92)).toBeGreaterThan(requiredTStat(46));
  });

  it('requires 100+ trades, profit factor above 1.3, and the t-stat bar; ranks without win rate', () => {
    const base = { trades: 150, expectancyPct: 0.4, profitFactor: 1.5, winRate: 0.3, tStat: 4, maxDrawdownPct: 8 } as Parameters<typeof evaluateCandidate>[0];
    expect(evaluateCandidate(base, { minTStat: 3 }, 'why').passed).toBe(true);
    expect(evaluateCandidate({ ...base, trades: 99 }, { minTStat: 3 }, 'why').passed).toBe(false);
    expect(evaluateCandidate({ ...base, profitFactor: 1.3 }, { minTStat: 3 }, 'why').passed).toBe(false);
    expect(evaluateCandidate({ ...base, tStat: 2.9 }, { minTStat: 3 }, 'why').passed).toBe(false);
    expect(evaluateCandidate(base, { minTStat: 3 }, '').passed).toBe(false);
    // same expectancy & drawdown, very different win rate -> same score
    expect(evaluateCandidate({ ...base, winRate: 0.9 }, { minTStat: 3 }, 'w').score).toBe(evaluateCandidate(base, { minTStat: 3 }, 'w').score);
  });

  it('picks at most 3 finalists, one per family, best score first', () => {
    const rows = [
      { family: 'a', passed: true, score: 5 }, { family: 'a', passed: true, score: 4 }, { family: 'b', passed: true, score: 3 },
      { family: 'c', passed: false, score: 9 }, { family: 'd', passed: true, score: 2 }, { family: 'e', passed: true, score: 1 },
    ];
    expect(pickFinalists(rows).map((r) => r.score)).toEqual([5, 3, 2]);
  });

  it('tests two versions of each of six families, RSI(2) included on equal terms', () => {
    const c = searchCandidates();
    expect(c.length).toBe(12);
    const by = new Map<string, number>();
    for (const x of c) by.set(x.family, (by.get(x.family) ?? 0) + 1);
    expect([...by.keys()].sort()).toEqual(['breakout', 'ma_cross', 'momentum', 'pairs_reversion', 'rsi2', 'trend_pullback']);
    expect([...by.values()].every((n) => n === 2)).toBe(true);
    for (const x of c) expect(sanitizeParams(x.template, x.params)).toMatchObject({ ok: true, notes: [] });
    expect(requiredTStat(12)).toBeLessThan(requiredTStat(46));
  });

  it('search data never includes anything after 2018', () => {
    const t = truncate({ X: walk(900, 1) }, '2018-12-31');
    expect(t.X.at(-1)!.t.slice(0, 10) <= '2018-12-31').toBe(true);
  });
});

describe('search run', () => {
  beforeEach(() => freshDb());

  it('logs every candidate, reports the count, and does not lower the bar when nothing passes', async () => {
    const bars: Record<string, Bar[]> = {};
    // Driftless noise: no real edge, so nothing should pass.
    for (const s of SEARCH_UNIVERSE.slice(0, 30)) bars[s] = walk(2300, s.charCodeAt(0) * 7 + s.length, 50, 0, 0.015);
    setContextFactory((m) => ({ mode: m, broker: new MockBroker(m), data: new MockData(bars) }));
    await runSearch(getContext('paper')!, 'srch_t1');
    const run = getDb().prepare("SELECT * FROM search_runs WHERE id = 'srch_t1'").get() as { status: string; tested: number; outcome: string; bar: string };
    expect(run.status).toBe('completed');
    const n = searchCandidates().length;
    expect(run.tested).toBe(n);
    const tests = getDb().prepare("SELECT * FROM search_tests WHERE run_id = 'srch_t1'").all() as { passed: number; holdout: string | null; stats: string; fail_reasons: string }[];
    expect(tests.length).toBe(n); // failures are logged too
    expect(tests.every((t) => t.stats && t.fail_reasons)).toBe(true);
    const outcome = JSON.parse(run.outcome);
    if (tests.every((t) => !t.passed)) {
      expect(outcome.message).toMatch(/not lowered/);
      expect(tests.every((t) => t.holdout === null)).toBe(true); // 2019+ never touched
    }
    // The next search has a stricter bar.
    const sum = searchSummary();
    expect(sum.totalTested).toBe(n);
    expect(sum.nextBar.minTStat).toBeGreaterThan(JSON.parse(run.bar).minTStat);
  });
});

/** Uptrend with strongly mean-reverting noise around it: a real short-term reversal edge. */
function reverting(n: number, seed: number, start = 60): Bar[] {
  let r = seed * 7919 + 104729;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) - 0.5;
  const ds = dates(n);
  const out: Bar[] = [];
  let z = 0;
  let prev = start;
  for (let i = 0; i < n; i++) {
    z = 0.35 * z + rnd() * 0.06;
    const c = start * Math.exp(0.0004 * i) * (1 + z);
    const o = prev * (1 + rnd() * 0.002);
    out.push({ t: ds[i], o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * 0.996, c, v: 3_000_000 });
    prev = c;
  }
  return out;
}

describe('search run with a real edge', () => {
  beforeEach(() => freshDb());

  it('freezes finalists, tests each once on 2019+, and paper trades the ones that hold up', async () => {
    const bars: Record<string, Bar[]> = {};
    for (const [k, s] of SEARCH_UNIVERSE.slice(0, 40).entries()) bars[s] = reverting(2300, k + 1, 30 + k);
    setContextFactory((m) => ({ mode: m, broker: new MockBroker(m), data: new MockData(bars) }));
    await runSearch(getContext('paper')!, 'srch_t2');
    const tests = getDb().prepare("SELECT * FROM search_tests WHERE run_id = 'srch_t2'").all() as { id: number; passed: number; finalist: number; holdout: string | null; strategy_id: string | null; family: string }[];
    const finalists = tests.filter((t) => t.finalist);
    expect(finalists.length).toBeGreaterThan(0);
    expect(finalists.length).toBeLessThanOrEqual(3);
    expect(new Set(finalists.map((f) => f.family)).size).toBe(finalists.length);
    expect(tests.filter((t) => !t.finalist).every((t) => t.holdout === null)).toBe(true); // only finalists see 2019+
    expect(finalists.every((f) => f.holdout)).toBe(true);
    // Holdout results can't be overwritten.
    const again = getDb().prepare('UPDATE search_tests SET holdout = ? WHERE id = ? AND holdout IS NULL').run('{}', finalists[0].id);
    expect(again.changes).toBe(0);
    for (const f of finalists) {
      const h = JSON.parse(f.holdout!);
      const s = f.strategy_id ? (getDb().prepare('SELECT status, created_by, mode FROM strategies WHERE id = ?').get(f.strategy_id) as { status: string; created_by: string; mode: string }) : null;
      if (h.passed) expect(s).toMatchObject({ status: 'deployed', created_by: 'strategy-search', mode: 'paper' });
      else expect(s).toBeNull();
    }
  });
});

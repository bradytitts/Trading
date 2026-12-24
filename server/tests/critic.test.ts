import { beforeEach, describe, expect, it } from 'vitest';
import { getDb, getSetting, setSetting } from '../db.js';
import { AiBudget, setLlmOverride } from '../ai/openai.js';
import { critiqueStrategy, critiqueTrade, parseIssues } from '../agents/critic.js';
import type { StrategyRow } from '../agents/strategy.js';
import type { BacktestResult } from '../engine/backtester.js';
import type { Features } from '../engine/indicators.js';
import { setContextFactory } from '../engine/context.js';
import { retestDue, runCycle } from '../engine/orchestrator.js';
import { BASE_UNIVERSE, BACKTEST_BASKET } from '../agents/universe.js';
import { MockBroker, MockData, makeBars } from './mockBroker.js';
import { freshDb } from './setup.js';

const reply = (data: unknown) => setLlmOverride(async () => ({ ok: true, data, error: null, model: 'test', tokens: 1 }));

const strat = { id: 's1', mode: 'paper', name: 'Pullback A', template: 'trend_pullback', params: {}, rationale: 'x' } as unknown as StrategyRow;
const seg = { trades: 40, winRate: 0.55, avgReturnPct: 0.6, expectancyPct: 0.6, profitFactor: 1.5, totalReturnPct: 24, maxDrawdownPct: 8, sharpe: 1.1, avgBarsHeld: 5, exposureNote: '' };
const passing = { symbols: ['A', 'B', 'C'], inSample: seg, outSample: seg, reasons: [], overfitWarnings: [], start: '2021', splitDate: '2024', end: '2025' } as unknown as BacktestResult;

const feats = { price: 100, sma20: 98, sma50: 95, sma200: 90, rsi14: 45, atr14: 2, atrPct: 0.02, roc20: 2, roc60: 5, vol20: 0.015, avgDollarVolume20: 5e8, volumeRatio: 1, high52w: 110, distFrom52wHighPct: -9, lastBarDate: '2025-01-01' } as Features;
const trade = (s = strat) => ({
  symbol: 'AAPL', strategy: s, features: feats, price: 100, stop: 96, target: 106,
  research: { summary: '', bullCase: [], bearCase: [], newsSentiment: 0.1, confidence: 0.7, keyRisks: [], dataGaps: [], source: 'ai' as const },
  regime: { label: 'risk_on' as const, spyAbove200: true, spyAbove50: true, breadthAbove50Pct: 60, spyVolAnnualPct: 15, spyRoc20Pct: 2 },
});

describe('critic calibration', () => {
  beforeEach(() => freshDb());

  it('downgrades "critical" issues that cite no numbers', () => {
    const xs = parseIssues({ issues: [{ severity: 'critical', issue: 'markets can change', evidence: 'general risk' }, { severity: 'critical', issue: 'one trade dominates', evidence: '1 trade = 70% of profit' }, { severity: 'weird', issue: 'x' }] });
    expect(xs.map((x) => x.severity)).toEqual(['major', 'critical', 'minor']);
    expect(parseIssues({ approve: false })).toEqual([]);
  });

  it('approves a strategy that passed all tests when the AI only has general concerns', async () => {
    reply({ issues: [{ severity: 'minor', issue: 'past performance may not repeat', evidence: '' }, { severity: 'critical', issue: 'could be overfit', evidence: 'feels too good' }] });
    const v = await critiqueStrategy('paper', 'c1', strat, passing, new AiBudget(5));
    expect(v.approve).toBe(true);
  });

  it('still rejects on a specific, evidence-backed critical issue', async () => {
    reply({ issues: [{ severity: 'critical', issue: 'profit comes from one outlier trade', evidence: 'largest trade 62% of total return' }] });
    const v = await critiqueStrategy('paper', 'c1', strat, passing, new AiBudget(5));
    expect(v.approve).toBe(false);
  });

  it('can never approve a strategy the rules reject', async () => {
    reply({ issues: [] });
    const v = await critiqueStrategy('paper', 'c1', strat, { ...passing, reasons: ['too few trades'] } as BacktestResult, new AiBudget(5));
    expect(v.approve).toBe(false);
  });

  it('shrinks trade size for major concerns instead of rejecting', async () => {
    reply({ issues: [{ severity: 'major', issue: 'earnings soon', evidence: '' }, { severity: 'minor', issue: 'x', evidence: '' }] });
    const v = await critiqueTrade('paper', 'c1', trade(), new AiBudget(5));
    expect(v.approve).toBe(true);
    expect(v.confidenceScale).toBeCloseTo(0.75);
  });
});

describe('weekly re-test', () => {
  beforeEach(() => freshDb());

  it('re-tests deployed strategies on fresh data and retires ones that no longer qualify', async () => {
    const bars: Record<string, ReturnType<typeof makeBars>> = {};
    for (const s of new Set([...BASE_UNIVERSE.slice(0, 12), ...BACKTEST_BASKET, 'SPY', 'QQQ'])) bars[s] = makeBars(320, 50, 100, false);
    setContextFactory((m) => ({ mode: m, broker: new MockBroker(m), data: new MockData(bars) }));
    getDb().prepare("INSERT INTO strategies(id, mode, name, template, params, status, created_by, created_at) VALUES ('old','paper','Old idea','trend_pullback',?, 'deployed','test',datetime('now'))")
      .run(JSON.stringify({ trendSma: 50, rsiLen: 2, rsiEntry: 30, stopAtr: 2, targetAtr: 3, maxHoldDays: 10 }));
    expect(retestDue('paper')).toBe(true);
    const r = await runCycle('paper', 'develop', 'schedule');
    expect(r.ok, r.error).toBe(true);
    const row = getDb().prepare("SELECT status, status_reason FROM strategies WHERE id='old'").get() as { status: string; status_reason: string };
    // Smooth synthetic data gives too few trades to qualify, so the re-test must retire it.
    expect(row.status).toBe('retired');
    expect(row.status_reason).toMatch(/weekly re-test/);
    expect(retestDue('paper')).toBe(false);
    expect(getSetting('paper.lastRetestAt', null)).not.toBeNull();
  });

  it('is due again after 7 days', () => {
    setSetting('paper.lastRetestAt', new Date(Date.now() - 8 * 86_400_000).toISOString());
    expect(retestDue('paper')).toBe(true);
    setSetting('paper.lastRetestAt', new Date(Date.now() - 2 * 86_400_000).toISOString());
    expect(retestDue('paper')).toBe(false);
  });
});

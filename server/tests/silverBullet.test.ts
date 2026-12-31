import { beforeEach, describe, expect, it } from 'vitest';
import type { Bar } from '../broker/types.js';
import { getDb } from '../db.js';
import { DEFAULT_LIMITS } from '../engine/state.js';
import { aggregate, findSetup, nyTime, playSetup, simulateSilverBullet, toDays } from '../engine/silverBullet.js';
import { silverBulletTick } from '../engine/intraday.js';
import { dailyTemplates, sanitizeParams } from '../engine/strategies.js';
import { candidatesFor, silverCandidates } from '../engine/search.js';
import { insertStrategy, setStrategyStatus } from '../agents/strategy.js';
import { setContextFactory, getContext } from '../engine/context.js';
import { reconcile } from '../engine/reconcile.js';
import { MockBroker, MockData } from './mockBroker.js';
import { freshDb } from './setup.js';

/** 2017-03-15 is in daylight time: 9:30 New York = 13:30 UTC. */
const at = (minFrom930: number, date = '2017-03-15', utcHourAt930 = 13) => new Date(Date.parse(`${date}T${String(utcHourAt930).padStart(2, '0')}:30:00Z`) + minFrom930 * 60_000).toISOString();
const B = (i: number, o: number, h: number, l: number, c: number, date?: string): Bar => ({ t: at(i, date), o, h, l, c, v: 50_000 });

/**
 * A textbook long Silver Bullet:
 *  9:30–9:59 range 100.0–102 (morning high 102 at 9:45, low 100.0 at 9:50)
 *  10:10–10:11 sweep below 100.0 to 99.50
 *  10:13 displacement up through the 100.6 short-term high; gap 99.80–100.30 confirmed at 10:14
 *  10:20 pullback into the gap fills the limit at 100.30; rally hits the 102 target at 10:40
 */
function textbookDay(date = '2017-03-15', pullbackLow = 100.2): Bar[] {
  const b: Bar[] = [];
  for (let i = 0; i < 30; i++) b.push(B(i, 100.5, i === 15 ? 102 : 101, i === 20 ? 100.0 : 100.2, 100.5, date));
  for (let i = 30; i < 40; i++) b.push(B(i, 100.5, 100.6, 100.2, 100.4, date));
  b.push(B(40, 100.3, 100.35, 99.6, 99.8, date)); // 10:10 sweep
  b.push(B(41, 99.8, 99.9, 99.5, 99.7, date)); // 10:11 sweep low 99.50
  b.push(B(42, 99.7, 99.8, 99.6, 99.75, date)); // 10:12 (d-1, high 99.80)
  b.push(B(43, 99.75, 100.9, 99.7, 100.8, date)); // 10:13 displacement + MSS
  b.push(B(44, 100.8, 101.0, 100.3, 100.9, date)); // 10:14 (d+1, low 100.30) -> armed
  for (let i = 45; i < 50; i++) b.push(B(i, 100.8, 101.0, 100.5, 100.8, date));
  b.push(B(50, 100.6, 100.7, pullbackLow, 100.5, date)); // 10:20 pullback
  for (let i = 51; i <= 70; i++) {
    const c = 100.5 + ((i - 50) * 1.6) / 20;
    b.push(B(i, c - 0.05, c + 0.05, c - 0.1, c, date));
  }
  for (let i = 71; i < 390; i++) b.push(B(i, 101.5, 101.6, 101.4, 101.5, date));
  return b;
}
const p = { timeframe: 1, minRR: 2 };

describe('Silver Bullet rules', () => {
  it('converts to New York time in summer and winter', () => {
    expect(nyTime('2017-03-15T13:30:00Z')).toEqual({ date: '2017-03-15', minute: 570 });
    expect(nyTime('2017-01-10T14:30:00Z')).toEqual({ date: '2017-01-10', minute: 570 });
    expect(nyTime('2017-01-11T02:00:00Z').date).toBe('2017-01-10');
  });

  it('finds the setup: entry at the gap, stop under the sweep low, target the morning high', () => {
    const d = toDays(textbookDay())[0];
    expect(d.m.length).toBe(390);
    const s = findSetup(d, 1, p)!;
    expect(s).toMatchObject({ entry: 100.3, stop: 99.49, target: 102, armedMinute: 615 });
  });

  it('uses only bars seen so far (no peeking ahead)', () => {
    const d = toDays(textbookDay())[0];
    expect(findSetup(d, 1, p, 44)).toBeNull(); // the gap's third bar hasn't closed yet
    expect(findSetup(d, 1, p, 45)?.entry).toBe(100.3);
  });

  it('fills on the pullback and exits at the target', () => {
    const d = toDays(textbookDay())[0];
    const r = playSetup(d, findSetup(d, 1, p)!)!;
    expect(r).toMatchObject({ entry: 100.3, exit: 102, reason: 'target', entryMinute: 620 });
  });

  it('skips the trade when there is not enough room to the target', () => {
    const d = toDays(textbookDay())[0];
    expect(findSetup(d, 1, { timeframe: 1, minRR: 3 })).toBeNull();
  });

  it('no fill if price never comes back to the gap before 11:00', () => {
    const d = toDays(textbookDay('2017-03-15', 100.45))[0];
    expect(playSetup(d, findSetup(d, 1, p)!)).toBeNull();
  });

  it('5-minute version runs on the same day', () => {
    const d = toDays(textbookDay())[0];
    const a = aggregate(d, 5);
    expect(a.m.length).toBe(78);
    expect(a.m[0]).toBe(570);
    findSetup(a, 5, { timeframe: 5, minRR: 2 }); // must not throw; result depends on the 5-minute shape
  });

  it('backtest sizes with your risk limits and closes every day', () => {
    const r = simulateSilverBullet({ QQQ: toDays(textbookDay()) }, p, { limits: DEFAULT_LIMITS, costs: { slippageBps: 1, commissionPerShare: 0, secFeeRate: 0 }, startingEquity: 10_000, haltResetDays: 5 });
    expect(r.stats.trades).toBe(1);
    const t = r.trades[0];
    expect(t.qty).toBe(4); // 5% position cap binds before 0.5% risk
    expect(t.reason).toBe('target');
    expect(r.stats.expectancyPct).toBeGreaterThan(1.5);
  });

  it('is kept out of the daily lab and has its own fixed search set', () => {
    expect(dailyTemplates().some((t) => t.id === 'silver_bullet')).toBe(false);
    for (const c of silverCandidates()) expect(sanitizeParams(c.template, c.params).ok).toBe(true);
    expect(candidatesFor('silver')).toHaveLength(2);
  });
});

describe('Silver Bullet live loop (paper)', () => {
  let b: MockBroker;
  let data: MockData;
  const nowAt = (min: number) => Date.parse(at(min)) + 5_000;
  beforeEach(() => {
    freshDb();
    b = new MockBroker('paper');
    const daily: Bar[] = [];
    for (let i = 0; i < 30; i++) daily.push({ t: new Date(Date.UTC(2017, 1, 1 + i)).toISOString(), o: 100, h: 101, l: 99, c: 100, v: 30_000_000 });
    data = new MockData({ QQQ: daily });
    data.intraday = { QQQ: textbookDay() };
    setContextFactory((m) => ({ mode: m, broker: b, data }));
    const s = insertStrategy('paper', { template: 'silver_bullet', params: p, rationale: 'test', createdBy: 'strategy-search', aiUsed: false });
    setStrategyStatus('paper', s.id, 'deployed', 'test');
  });

  it('places a limit buy with stop and target once the setup arms', async () => {
    expect(await silverBulletTick('paper', nowAt(44))).toMatch(/0 Silver Bullet/); // not armed yet at 10:14
    expect(await silverBulletTick('paper', nowAt(46))).toMatch(/1 Silver Bullet/);
    const o = b.submitCalls.at(-1)!;
    expect(o).toMatchObject({ symbol: 'QQQ', side: 'buy', type: 'limit', limitPrice: 100.3, timeInForce: 'day', bracket: { stopLoss: 99.49, takeProfit: 102 } });
    expect(await silverBulletTick('paper', nowAt(47))).toMatch(/0 Silver Bullet/); // one trade per symbol per day
  });

  it('does not chase a setup that already ran', async () => {
    expect(await silverBulletTick('paper', nowAt(60))).toMatch(/0 Silver Bullet/);
    expect(b.submitCalls.length).toBe(0);
  });

  it('places no new entries with autopilot off', async () => {
    expect(await silverBulletTick('paper', nowAt(46), false)).toMatch(/autopilot off/);
    expect(b.submitCalls.length).toBe(0);
  });

  it('cancels an unfilled entry at 11:00', async () => {
    await silverBulletTick('paper', nowAt(46));
    await silverBulletTick('paper', nowAt(91));
    const entry = b.orders.find((x) => x.side === 'buy')!;
    expect(entry.status).toBe('canceled');
  });

  it('closes its position at 15:55', async () => {
    await silverBulletTick('paper', nowAt(46));
    const entry = b.orders.find((x) => x.side === 'buy')!;
    b.fillEntry(entry.id, 100.3);
    await reconcile(getContext('paper')!, null);
    expect((getDb().prepare("SELECT status FROM trades").get() as { status: string }).status).toBe('open');
    expect(await silverBulletTick('paper', nowAt(386))).toMatch(/1 Silver Bullet position/);
    const exit = b.submitCalls.at(-1)!;
    expect(exit).toMatchObject({ symbol: 'QQQ', side: 'sell', type: 'market' });
  });
});

describe('Silver Bullet strategy search', () => {
  it('runs end to end and logs every test, failing honestly with too few trades', async () => {
    freshDb();
    const b = new MockBroker('paper');
    const data = new MockData({});
    data.intraday = { QQQ: [...textbookDay('2017-03-15'), ...textbookDay('2019-03-13')] };
    setContextFactory((m) => ({ mode: m, broker: b, data }));
    const { runSearch } = await import('../engine/search.js');
    await runSearch(getContext('paper')!, 'srch_sb', 'silver');
    const run = getDb().prepare("SELECT status, error, outcome FROM search_runs WHERE id = 'srch_sb'").get() as { status: string; error: string | null; outcome: string };
    expect(run.error).toBeNull();
    expect(run.status).toBe('completed');
    const tests = getDb().prepare("SELECT stats, passed, fail_reasons FROM search_tests WHERE run_id = 'srch_sb'").all() as { stats: string; passed: number; fail_reasons: string }[];
    expect(tests).toHaveLength(2);
    expect(JSON.parse(tests[0].stats).trades).toBe(1); // only the 2017 day is in the search period
    expect(tests[0].passed).toBe(0);
    expect(tests[0].fail_reasons).toMatch(/need 100/);
  }, 60_000);
});

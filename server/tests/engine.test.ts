import { describe, expect, it, beforeEach, vi } from 'vitest';
import { config } from '../config.js';
import { getDb, setSetting } from '../db.js';
import { AlpacaBroker } from '../broker/alpaca.js';
import { setContextFactory, getContext } from '../engine/context.js';
import { submitTracked, cancelEntryOrders } from '../agents/execution.js';
import { reconcile } from '../engine/reconcile.js';
import { runCycle, accountModeCheck, startScheduler, stopScheduler } from '../engine/orchestrator.js';
import { createTrade, getTrade } from '../engine/trades.js';
import { setEmergency, setEngineSettings, getLiveActivation, setLiveActivation, liveOrderGate, keyFingerprint, limitsHash, getLimits } from '../engine/state.js';
import { runBacktest } from '../engine/backtester.js';
import { sanitizeParams } from '../engine/strategies.js';
import { MockBroker, MockData, makeBars } from './mockBroker.js';
import { freshDb } from './setup.js';
import { BASE_UNIVERSE } from '../agents/universe.js';

function setup(mode: 'paper' | 'live' = 'paper') {
  const brokers = { paper: new MockBroker('paper'), live: new MockBroker('live') };
  const bars: Record<string, ReturnType<typeof makeBars>> = { SPY: makeBars(320, 300, 450, false), QQQ: makeBars(320, 300, 450, false) };
  for (const s of BASE_UNIVERSE.slice(0, 12)) bars[s] = makeBars(320, 50, 100, s === 'AAPL' || s === 'MSFT');
  setContextFactory((m) => ({ mode: m, broker: brokers[m], data: new MockData(bars) }));
  return { brokers, bars, b: brokers[mode] };
}

function deployStrategy(mode: 'paper' | 'live') {
  getDb().prepare("INSERT INTO strategies(id, mode, name, template, params, status, created_by, created_at) VALUES (?,?,?,?,?, 'deployed', 'test', datetime('now'))")
    .run(`s_${mode}`, mode, 'Test pullback', 'trend_pullback', JSON.stringify({ trendSma: 50, rsiLen: 2, rsiEntry: 30, stopAtr: 2, targetAtr: 3, maxHoldDays: 10 }));
  setSetting(`${mode}.lastRetestAt`, new Date().toISOString()); // just tested
}

describe('mode separation', () => {
  beforeEach(() => freshDb());

  it('binds each Alpaca client to its own endpoint and keys', () => {
    config.alpaca.paper.keyId = 'PKTEST'; config.alpaca.paper.secret = 's1';
    config.alpaca.live.keyId = 'AKTEST'; config.alpaca.live.secret = 's2';
    const p = new AlpacaBroker('paper') as unknown as { base: string; headers: Record<string, string> };
    const l = new AlpacaBroker('live') as unknown as { base: string; headers: Record<string, string> };
    expect(p.base).toBe('https://paper-api.alpaca.markets');
    expect(l.base).toBe('https://api.alpaca.markets');
    expect(p.headers['APCA-API-KEY-ID']).toBe('PKTEST');
    expect(l.headers['APCA-API-KEY-ID']).toBe('AKTEST');
  });

  it('refuses mismatched accounts (paper keys -> live account and vice versa)', () => {
    const paper = new MockBroker('paper').account;
    const live = new MockBroker('live').account;
    expect(accountModeCheck('paper', paper)).toBeNull();
    expect(accountModeCheck('paper', live)).toMatch(/non-paper/);
    expect(accountModeCheck('live', paper)).toMatch(/PAPER/);
  });

  it('keeps contexts and records separate per mode', async () => {
    const { brokers } = setup();
    expect(getContext('paper')!.broker).toBe(brokers.paper);
    expect(getContext('live')!.broker).toBe(brokers.live);
    await submitTracked(getContext('paper')!, null, { symbol: 'AAPL', side: 'buy', qty: 1, type: 'market', timeInForce: 'day' }, { purpose: 'entry', tradeId: null, key: 'k1' });
    expect(brokers.live.submitCalls.length).toBe(0);
    expect((getDb().prepare("SELECT COUNT(*) n FROM orders WHERE mode='live'").get() as { n: number }).n).toBe(0);
    expect((getDb().prepare("SELECT COUNT(*) n FROM orders WHERE mode='paper'").get() as { n: number }).n).toBe(1);
  });
});

describe('live order lock', () => {
  beforeEach(() => freshDb());

  it('blocks real orders before activation without touching the network', async () => {
    config.alpaca.live.keyId = 'AKTEST'; config.alpaca.live.secret = 's2';
    config.allowLiveTrading = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const live = new AlpacaBroker('live');
    await expect(live.submitOrder({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market', timeInForce: 'day', clientOrderId: 'x' })).rejects.toThrow(/LIVE ORDER BLOCKED/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('requires every activation step, and the env interlock', () => {
    config.alpaca.live.keyId = 'AKTEST'; config.alpaca.live.secret = 's2';
    config.allowLiveTrading = true;
    expect(liveOrderGate().allowed).toBe(false);
    const full = { enabled: true, confirmedAt: 'now', verifiedAccount: { accountNumber: 'LIVE999', status: 'ACTIVE', currency: 'USD', verifiedAt: 'now', keyFingerprint: keyFingerprint('AKTEST') }, riskAck: { hash: limitsHash(getLimits('live')), at: 'now' } };
    setLiveActivation(full);
    expect(liveOrderGate().allowed).toBe(true);
    config.allowLiveTrading = false;
    expect(liveOrderGate().allowed).toBe(false);
    config.allowLiveTrading = true;
    config.alpaca.live.keyId = 'AKOTHER'; // keys swapped after verification
    expect(liveOrderGate().reasons.join()).toMatch(/credentials changed/);
    config.alpaca.live.keyId = 'AKTEST';
    setLiveActivation({ ...getLiveActivation(), riskAck: null });
    expect(liveOrderGate().allowed).toBe(false);
    config.allowLiveTrading = false;
  });

  it('a live cycle places no entries while live is not activated', async () => {
    const { brokers } = setup('live');
    deployStrategy('live');
    const r = await runCycle('live', 'full', 'manual');
    expect(r.ok).toBe(true);
    expect(brokers.live.submitCalls.length).toBe(0);
    expect(brokers.paper.submitCalls.length).toBe(0);
  });
});

describe('duplicate-order prevention', () => {
  beforeEach(() => freshDb());

  it('refuses a second order with the same intent', async () => {
    const { b } = setup();
    const ctx = getContext('paper')!;
    const req = { symbol: 'AAPL', side: 'buy' as const, qty: 1, type: 'market' as const, timeInForce: 'day' as const };
    const r1 = await submitTracked(ctx, null, req, { purpose: 'entry', tradeId: null, key: 'same' });
    const r2 = await submitTracked(ctx, null, req, { purpose: 'entry', tradeId: null, key: 'same' });
    expect(r1.status).toBe('submitted');
    expect(r2.status).toBe('duplicate');
    expect(b.submitCalls.length).toBe(1);
  });

  it('after a network error, looks up the order instead of resending', async () => {
    const { b } = setup();
    b.failNextSubmitAfterAccept = true;
    const r = await submitTracked(getContext('paper')!, null, { symbol: 'MSFT', side: 'buy', qty: 1, type: 'market', timeInForce: 'day' }, { purpose: 'entry', tradeId: null, key: 'net' });
    expect(r.status).toBe('submitted');
    expect(b.submitCalls.length).toBe(1);
    expect(b.orders.length).toBe(1);
  });

  it('records broker rejections', async () => {
    const { b } = setup();
    b.rejectNextSubmit = 'insufficient buying power';
    const r = await submitTracked(getContext('paper')!, null, { symbol: 'MSFT', side: 'buy', qty: 1, type: 'market', timeInForce: 'day' }, { purpose: 'entry', tradeId: null, key: 'rej' });
    expect(r.status).toBe('rejected');
    expect((getDb().prepare("SELECT status FROM orders WHERE symbol='MSFT'").get() as { status: string }).status).toBe('submit_failed');
  });
});

describe('reconciliation and trade lifecycle', () => {
  beforeEach(() => freshDb());

  it('opens on entry fill and closes with realized P&L on stop fill', async () => {
    const { b } = setup();
    const ctx = getContext('paper')!;
    const tradeId = createTrade({ mode: 'paper', symbol: 'AAPL', strategyId: null, qty: 5, plannedEntry: 100, stop: 95, target: 110, maxHoldDays: 10, reasoning: 'test', researchId: null, cycleId: null });
    const r = await submitTracked(ctx, null, { symbol: 'AAPL', side: 'buy', qty: 5, type: 'market', timeInForce: 'gtc', bracket: { stopLoss: 95, takeProfit: 110 } }, { purpose: 'entry', tradeId, key: tradeId });
    if (r.status !== 'submitted') throw new Error('not submitted');
    b.fillEntry(r.order.id, 100.5);
    await reconcile(ctx, null);
    expect(getTrade('paper', tradeId)!.status).toBe('open');
    expect(getTrade('paper', tradeId)!.entry_price).toBe(100.5);
    b.fillLeg(r.order.id, 'stop', 95);
    await reconcile(ctx, null);
    const t = getTrade('paper', tradeId)!;
    expect(t.status).toBe('closed');
    expect(t.exit_reason).toBe('stop loss hit');
    expect(t.realized_pl).toBeCloseTo((95 - 100.5) * 5);
  });

  it('marks orders that never reached the broker as failed, without resending', async () => {
    setup();
    getDb().prepare("INSERT INTO orders(mode, client_order_id, symbol, side, qty, type, purpose, status, updated_at) VALUES ('paper','ghost','AAPL','buy',1,'market','entry','pending_submit', ?)").run(new Date(Date.now() - 600_000).toISOString());
    const out = await reconcile(getContext('paper')!, null);
    expect((getDb().prepare("SELECT status FROM orders WHERE client_order_id='ghost'").get() as { status: string }).status).toBe('submit_failed');
    expect(out.discrepancies.join()).toMatch(/never reached the broker/);
  });
});

describe('emergency stop', () => {
  beforeEach(() => freshDb());

  it('cancels open entry orders but keeps protective stops and positions', async () => {
    const { b } = setup();
    const ctx = getContext('paper')!;
    const r1 = await submitTracked(ctx, null, { symbol: 'AAPL', side: 'buy', qty: 2, type: 'market', timeInForce: 'gtc', bracket: { stopLoss: 90, takeProfit: 120 } }, { purpose: 'entry', tradeId: null, key: 'a' });
    if (r1.status !== 'submitted') throw new Error();
    b.fillEntry(r1.order.id, 100);
    await submitTracked(ctx, null, { symbol: 'MSFT', side: 'buy', qty: 1, type: 'market', timeInForce: 'gtc', bracket: { stopLoss: 90, takeProfit: 120 } }, { purpose: 'entry', tradeId: null, key: 'b' });
    setEmergency('paper', true, 'test');
    const out = await cancelEntryOrders(ctx, null);
    expect(out.cancelled.length).toBe(1);
    expect(b.orders.find((o) => o.symbol === 'MSFT')!.status).toBe('canceled');
    const aapl = b.orders.find((o) => o.symbol === 'AAPL')!;
    expect(aapl.legs.find((l) => l.type === 'stop')!.status).toBe('new'); // protection kept
    expect(b.positions.length).toBe(1); // not liquidated
  });

  it('a full cycle under emergency stop places no orders', async () => {
    const { b } = setup();
    deployStrategy('paper');
    setEmergency('paper', true, 'test');
    await runCycle('paper', 'full', 'manual');
    expect(b.submitCalls.length).toBe(0);
  });
});

describe('autonomous paper cycle (end-to-end with simulated broker)', () => {
  beforeEach(() => freshDb());

  it('scans, researches, critiques, sizes, risk-checks and places a bracket order — once', async () => {
    const { b } = setup();
    deployStrategy('paper');
    setEngineSettings('paper', { maxNewTradesPerCycle: 1 });
    const r = await runCycle('paper', 'full', 'manual');
    expect(r.ok, r.error).toBe(true);
    expect(b.submitCalls.length).toBe(1);
    const req = b.submitCalls[0];
    expect(['AAPL', 'MSFT']).toContain(req.symbol);
    expect(req.side).toBe('buy');
    expect(req.bracket).toBeDefined();
    expect(req.bracket!.stopLoss).toBeLessThan(req.bracket!.takeProfit);
    const price = 100; // approx
    expect(req.qty * price).toBeLessThanOrEqual(0.05 * 10_000 * 1.2);
    const agents = (getDb().prepare("SELECT DISTINCT agent FROM agent_messages WHERE mode='paper'").all() as { agent: string }[]).map((x) => x.agent);
    for (const a of ['scout', 'research', 'critic', 'portfolio', 'risk', 'execution']) expect(agents).toContain(a);
    const trade = getDb().prepare("SELECT * FROM trades WHERE mode='paper'").get() as { status: string; reasoning: string };
    expect(trade.status).toBe('pending');
    expect(trade.reasoning).toMatch(/Strategy/);
    // Second cycle: no duplicate order for the same symbol
    await runCycle('paper', 'full', 'manual');
    const symbols = b.submitCalls.map((c) => c.symbol);
    expect(new Set(symbols).size).toBe(symbols.length);
  });

  it('does not trade when no strategy has qualified', async () => {
    const { b } = setup();
    setSetting('paper.lastDevelopAt', new Date().toISOString()); // skip lab this cycle
    await runCycle('paper', 'full', 'manual');
    expect(b.submitCalls.length).toBe(0);
  });

  it('does not place entries when the market is closed', async () => {
    const { b } = setup();
    b.clockOpen = false;
    deployStrategy('paper');
    await runCycle('paper', 'full', 'manual');
    expect(b.submitCalls.length).toBe(0);
  });

  it('halts new orders after a daily-loss breach', async () => {
    const { b } = setup();
    deployStrategy('paper');
    b.account.equity = 9_850; b.account.lastEquity = 10_000; b.account.cash = 9_850;
    await runCycle('paper', 'full', 'manual');
    expect(b.submitCalls.length).toBe(0);
    const halt = JSON.parse((getDb().prepare("SELECT value FROM settings WHERE key='paper.halt'").get() as { value: string }).value);
    expect(halt.riskHalt.type).toBe('daily_loss');
  });
});

describe('restart recovery', () => {
  beforeEach(() => freshDb());
  it('marks cycles interrupted by a crash', () => {
    getDb().prepare("INSERT INTO cycles(id, mode, kind, started_at, status) VALUES ('c1','paper','full','2026-01-01','running')").run();
    startScheduler();
    stopScheduler();
    expect((getDb().prepare("SELECT status FROM cycles WHERE id='c1'").get() as { status: string }).status).toBe('interrupted');
  });
});

describe('backtester & strategy sanitization', () => {
  it('enters on the next bar open (no look-ahead) and applies costs', () => {
    const bars = { AAA: makeBars(600, 50, 120, false, 0.03) };
    const p = { trendSma: 50, rsiLen: 2, rsiEntry: 30, stopAtr: 2, targetAtr: 3, maxHoldDays: 10 };
    const noCost = runBacktest('trend_pullback', p, bars, { slippageBps: 0, commissionPerShare: 0, secFeeRate: 0 });
    const withCost = runBacktest('trend_pullback', p, bars, { slippageBps: 20, commissionPerShare: 0, secFeeRate: 0 });
    expect(noCost.inSample.trades + noCost.outSample.trades).toBeGreaterThan(0);
    expect(withCost.inSample.avgReturnPct).toBeLessThan(noCost.inSample.avgReturnPct);
    for (const t of noCost.sampleTrades) expect(t.entryDate > (bars.AAA[0].t)).toBe(true);
    expect(noCost.qualified).toBe(false); // one symbol: concentration + too few OOS trades
  });

  it('clamps AI-proposed parameters into allowed ranges', () => {
    const r = sanitizeParams('trend_pullback', { trendSma: 5000, rsiLen: 2, rsiEntry: 10, stopAtr: 0.1, targetAtr: 3, maxHoldDays: 10, evil: 1 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.params.trendSma).toBe(250);
      expect(r.params.stopAtr).toBe(1);
      expect('evil' in r.params).toBe(false);
    }
    expect(sanitizeParams('ma_cross', { fast: 50, slow: 20 }).ok).toBe(false);
  });
});

import { describe, expect, it, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateOrder, sizePosition, assessAccount, type ProposedOrder, type RiskState } from '../engine/riskEngine.js';
import { DEFAULT_LIMITS, validateLimits, getLimits, setLimitsByHuman, setEmergency, isHalted, getHalt, setRiskHalt, getLiveActivation, setLiveActivation, limitsHash } from '../engine/state.js';
import { MockBroker } from './mockBroker.js';
import { freshDb } from './setup.js';

const L = DEFAULT_LIMITS;

function state(over: Partial<RiskState> = {}): RiskState {
  const b = new MockBroker('paper');
  return { mode: 'paper', account: b.account, positions: [], openBuyOrderNotional: 0, openOrderSymbols: [], entriesToday: 0, halted: false, haltReasons: [], peakEquity: 10_000, ...over };
}
const buy = (over: Partial<ProposedOrder> = {}): ProposedOrder => ({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 4, price: 100, stopPrice: 95, assetClass: 'us_equity', tradable: true, avgDollarVolume: 1e9, purpose: 'entry', ...over });

describe('deterministic risk engine', () => {
  beforeEach(() => freshDb());

  it('approves a compliant order', () => {
    const d = evaluateOrder(buy(), state(), L);
    expect(d.violations).toEqual([]);
    expect(d.approved).toBe(true);
  });

  it('rejects positions above 5% of equity', () => {
    const d = evaluateOrder(buy({ qty: 6, stopPrice: 99 }), state(), L); // $600 > $500
    expect(d.approved).toBe(false);
    expect(d.violations.join()).toMatch(/max_position_size/);
  });

  it('rejects when total exposure would exceed 50%', () => {
    const positions = Array.from({ length: 5 }, (_, i) => ({ symbol: `S${i}`, qty: 10, side: 'long' as const, avgEntryPrice: 98, currentPrice: 98, marketValue: 980, unrealizedPl: 0, unrealizedPlpc: 0, changeToday: 0, assetClass: 'us_equity' }));
    const d = evaluateOrder(buy({ qty: 2 }), state({ positions }), L); // 4900 + 200 > 5000
    expect(d.violations.join()).toMatch(/max_total_exposure/);
  });

  it('rejects penny stocks, leveraged ETFs, options/crypto and illiquid names', () => {
    expect(evaluateOrder(buy({ price: 3, stopPrice: 2.8, qty: 10 }), state(), L).violations.join()).toMatch(/no_penny_stocks/);
    expect(evaluateOrder(buy({ symbol: 'TQQQ' }), state(), L).violations.join()).toMatch(/no_leveraged_etfs/);
    expect(evaluateOrder(buy({ assetClass: 'crypto' }), state(), L).violations.join()).toMatch(/us_equity_only/);
    expect(evaluateOrder(buy({ avgDollarVolume: 1000 }), state(), L).violations.join()).toMatch(/liquidity/);
    expect(evaluateOrder(buy({ avgDollarVolume: null }), state(), L).violations.join()).toMatch(/liquidity data unavailable/);
  });

  it('never uses margin: order cost must fit in available cash', () => {
    const s = state();
    s.account = { ...s.account, cash: 300 };
    expect(evaluateOrder(buy(), s, L).violations.join()).toMatch(/no_margin/);
    expect(evaluateOrder(buy(), state({ openBuyOrderNotional: 9_800 }), L).violations.join()).toMatch(/no_margin/);
  });

  it('requires a protective stop and caps risk per trade', () => {
    expect(evaluateOrder(buy({ stopPrice: undefined }), state(), L).violations.join()).toMatch(/protective_stop/);
    expect(evaluateOrder(buy({ stopPrice: 101 }), state(), L).violations.join()).toMatch(/protective_stop/);
    expect(evaluateOrder(buy({ stopPrice: 80 }), state(), L).violations.join()).toMatch(/max_risk_per_trade/); // 4*20=80 > 50
  });

  it('blocks entries on daily loss and drawdown breaches, and while halted', () => {
    const s = state();
    s.account = { ...s.account, equity: 9_880, lastEquity: 10_000 };
    expect(evaluateOrder(buy(), s, L).violations.join()).toMatch(/daily_loss_limit/);
    const s2 = state({ peakEquity: 10_600 }); // 5.66% DD
    expect(evaluateOrder(buy(), s2, L).violations.join()).toMatch(/drawdown_limit/);
    expect(evaluateOrder(buy(), state({ halted: true, haltReasons: ['Emergency stop active'] }), L).violations.join()).toMatch(/not_halted/);
  });

  it('prevents duplicates: existing position or open order in the symbol', () => {
    const pos = [{ symbol: 'AAPL', qty: 1, side: 'long' as const, avgEntryPrice: 100, currentPrice: 100, marketValue: 100, unrealizedPl: 0, unrealizedPlpc: 0, changeToday: 0, assetClass: 'us_equity' }];
    expect(evaluateOrder(buy(), state({ positions: pos }), L).violations.join()).toMatch(/no_existing_position/);
    expect(evaluateOrder(buy(), state({ openOrderSymbols: ['AAPL'] }), L).violations.join()).toMatch(/no_open_order/);
  });

  it('never allows short selling; exits allowed while halted', () => {
    const pos = [{ symbol: 'AAPL', qty: 3, side: 'long' as const, avgEntryPrice: 100, currentPrice: 100, marketValue: 300, unrealizedPl: 0, unrealizedPlpc: 0, changeToday: 0, assetClass: 'us_equity' }];
    expect(evaluateOrder({ ...buy(), side: 'sell', qty: 5, purpose: 'exit' }, state({ positions: pos }), L).approved).toBe(false);
    expect(evaluateOrder({ ...buy(), side: 'sell', qty: 1, symbol: 'MSFT', purpose: 'exit' }, state({ positions: pos }), L).approved).toBe(false);
    expect(evaluateOrder({ ...buy(), side: 'sell', qty: 3, purpose: 'exit' }, state({ positions: pos, halted: true, haltReasons: ['x'] }), L).approved).toBe(true);
  });

  it('rejects an order whose mode differs from the account context', () => {
    expect(evaluateOrder(buy({ mode: 'live' }), state(), L).violations.join()).toMatch(/mode_match/);
  });

  it('sizes positions by the tightest constraint', () => {
    const s = sizePosition({ equity: 10_000, cash: 10_000, currentExposure: 0, price: 100, stop: 98, confidenceScale: 1 }, L);
    expect(s.qty).toBe(5); // 5% cap = $500 = 5 shares (risk allows 25)
    const r = sizePosition({ equity: 10_000, cash: 10_000, currentExposure: 0, price: 100, stop: 80, confidenceScale: 1 }, L);
    expect(r.qty).toBe(2); // $50 risk / $20 = 2.5 -> 2
    expect(sizePosition({ equity: 10_000, cash: 10_000, currentExposure: 5_000, price: 100, stop: 98, confidenceScale: 1 }, L).qty).toBe(0);
  });

  it('flags account-level breaches', () => {
    const b = new MockBroker('paper');
    const a = { ...b.account, equity: 9_400, lastEquity: 9_600 };
    const r = assessAccount(a, 10_000, L);
    expect(r.drawdownBreached).toBe(true);
    expect(r.dailyLossBreached).toBe(true);
  });
});

describe('risk limit governance', () => {
  beforeEach(() => freshDb());

  it('enforces hard bounds on human-set limits (no margin, $5 floor)', () => {
    expect(validateLimits({ ...L, maxExposurePct: 150 }).ok).toBe(false);
    expect(validateLimits({ ...L, minPrice: 1 }).ok).toBe(false);
    expect(validateLimits({ ...L, maxPositionPct: 60, maxExposurePct: 50 }).ok).toBe(false);
    expect(validateLimits({ ...L, maxPositionPct: 4 }).ok).toBe(true);
  });

  it('changing live limits revokes live activation (re-verification required)', () => {
    setLiveActivation({ enabled: true, confirmedAt: 'x', verifiedAccount: null, riskAck: { hash: limitsHash(getLimits('live')), at: 'x' } });
    setLimitsByHuman('live', { ...L, maxPositionPct: 4 });
    expect(getLiveActivation().enabled).toBe(false);
    expect(getLiveActivation().riskAck).toBeNull();
    expect(getLimits('paper').maxPositionPct).toBe(5); // paper unaffected
  });

  it('AI agents have no code path that changes risk limits', () => {
    const dir = path.resolve(__dirname, '../agents');
    for (const f of fs.readdirSync(dir)) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/setLimitsByHuman|\.limits`|clearRiskHalt|setLiveActivation|resetPeakEquity/);
    }
    const orch = fs.readFileSync(path.resolve(__dirname, '../engine/orchestrator.ts'), 'utf8');
    expect(orch).not.toMatch(/setLimitsByHuman|clearRiskHalt|setLiveActivation/);
  });

  it('emergency stop and risk halts persist and block', () => {
    setEmergency('paper', true, 'test');
    expect(isHalted('paper').halted).toBe(true);
    expect(isHalted('live').halted).toBe(false);
    setEmergency('paper', false, 'done');
    setRiskHalt('paper', 'drawdown', 'dd');
    expect(getHalt('paper').riskHalt?.type).toBe('drawdown');
  });
});

import type { Mode } from '../config.js';
import type { Account, Position } from '../broker/types.js';
import type { RiskLimits } from './state.js';

/**
 * DETERMINISTIC RISK ENGINE
 * Pure functions: same inputs -> same outputs. AI agents never call setters on limits;
 * they only submit proposals, which are checked here before any order is sent.
 */

export const LEVERAGED_OR_INVERSE_ETFS = new Set([
  'TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'SPXL', 'SPXS', 'SPXU', 'UPRO', 'SDS', 'SSO', 'QLD', 'QID', 'TNA', 'TZA', 'LABU', 'LABD',
  'FAS', 'FAZ', 'UVXY', 'SVXY', 'VXX', 'UVIX', 'SVIX', 'TECL', 'TECS', 'NUGT', 'DUST', 'JNUG', 'JDST', 'YINN', 'YANG',
  'TMF', 'TMV', 'BOIL', 'KOLD', 'UCO', 'SCO', 'NVDL', 'NVDU', 'TSLL', 'TSLQ', 'TSLZ', 'CONL', 'MSTU', 'MSTX', 'BITX', 'SH', 'PSQ', 'DOG',
]);

export interface ProposedOrder {
  mode: Mode;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number; // latest real price used for sizing
  stopPrice?: number; // required for buys
  assetClass?: string;
  tradable?: boolean;
  avgDollarVolume?: number | null;
  purpose: 'entry' | 'exit' | 'liquidation';
}

export interface RiskState {
  mode: Mode;
  account: Account;
  positions: Position[];
  openBuyOrderNotional: number;
  openOrderSymbols: string[]; // symbols with any open (non-protective) order
  entriesToday: number;
  halted: boolean;
  haltReasons: string[];
  peakEquity: number | null;
}

export interface RiskDecision {
  approved: boolean;
  violations: string[];
  checks: { name: string; pass: boolean; detail: string }[];
}

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

export function evaluateOrder(o: ProposedOrder, s: RiskState, L: RiskLimits): RiskDecision {
  const checks: RiskDecision['checks'] = [];
  const add = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });

  add('mode_match', o.mode === s.mode, `order mode ${o.mode}, account context ${s.mode}`);
  add('whole_shares', Number.isInteger(o.qty) && o.qty > 0, `qty ${o.qty}`);
  add('valid_price', Number.isFinite(o.price) && o.price > 0, `price ${o.price}`);
  add('account_active', s.account.status === 'ACTIVE' && !s.account.tradingBlocked && !s.account.accountBlocked, `status ${s.account.status}`);

  const pos = s.positions.find((p) => p.symbol === o.symbol);

  if (o.side === 'sell') {
    // Exits reduce risk and are allowed even while halted, but can never create a short.
    const held = pos && pos.side === 'long' ? pos.qty : 0;
    add('no_short_selling', o.qty <= held, `selling ${o.qty}, holding ${held}`);
  } else {
    const equity = s.account.equity;
    const notional = o.qty * o.price;
    const existing = pos ? Math.abs(pos.marketValue) : 0;
    const exposure = s.positions.reduce((a, p) => a + Math.abs(p.marketValue), 0) + s.openBuyOrderNotional;
    add('not_halted', !s.halted, s.halted ? s.haltReasons.join('; ') : 'no halts');
    add('equity_positive', equity > 0, `equity $${fmt(equity)}`);
    add('us_equity_only', (o.assetClass ?? 'us_equity') === 'us_equity', `asset class ${o.assetClass ?? 'us_equity'} (no options/crypto)`);
    add('tradable', o.tradable !== false, o.tradable === false ? 'asset not tradable' : 'tradable');
    add('no_penny_stocks', o.price >= L.minPrice, `price $${fmt(o.price)} vs min $${L.minPrice}`);
    add('no_leveraged_etfs', !LEVERAGED_OR_INVERSE_ETFS.has(o.symbol), 'leveraged/inverse products are excluded');
    add('liquidity', o.avgDollarVolume == null ? false : o.avgDollarVolume >= L.minAvgDollarVolume,
      o.avgDollarVolume == null ? 'liquidity data unavailable' : `avg $vol $${fmt(o.avgDollarVolume)} vs min $${fmt(L.minAvgDollarVolume)}`);
    add('no_existing_position', !pos, pos ? `already holding ${pos.qty} ${o.symbol}` : 'no position');
    add('no_open_order', !s.openOrderSymbols.includes(o.symbol), 'no duplicate pending orders for symbol');
    add('max_position_size', existing + notional <= (L.maxPositionPct / 100) * equity + 1e-6,
      `$${fmt(existing + notional)} vs max $${fmt((L.maxPositionPct / 100) * equity)} (${L.maxPositionPct}%)`);
    add('max_total_exposure', exposure + notional <= (L.maxExposurePct / 100) * equity + 1e-6,
      `$${fmt(exposure + notional)} vs max $${fmt((L.maxExposurePct / 100) * equity)} (${L.maxExposurePct}%)`);
    const availableCash = s.account.cash - s.openBuyOrderNotional;
    add('no_margin', notional <= availableCash, `cost $${fmt(notional)} vs settled cash available $${fmt(availableCash)}`);
    add('max_open_positions', s.positions.length < L.maxOpenPositions, `${s.positions.length} open of max ${L.maxOpenPositions}`);
    add('max_orders_per_day', s.entriesToday < L.maxOrdersPerDay, `${s.entriesToday} entries today of max ${L.maxOrdersPerDay}`);
    const hasStop = o.stopPrice !== undefined && o.stopPrice > 0 && o.stopPrice < o.price;
    add('protective_stop', hasStop, hasStop ? `stop $${fmt(o.stopPrice!)}` : 'a stop below entry is required');
    if (hasStop) {
      const risk = o.qty * (o.price - o.stopPrice!);
      add('max_risk_per_trade', risk <= (L.maxRiskPerTradePct / 100) * equity + 1e-6,
        `risk $${fmt(risk)} vs max $${fmt((L.maxRiskPerTradePct / 100) * equity)} (${L.maxRiskPerTradePct}%)`);
    }
    const dl = dailyLossPct(s.account);
    add('daily_loss_limit', dl < L.maxDailyLossPct, `today ${dl.toFixed(2)}% loss vs max ${L.maxDailyLossPct}%`);
    const dd = drawdownPct(s.account.equity, s.peakEquity);
    add('drawdown_limit', dd < L.maxDrawdownPct, `drawdown ${dd.toFixed(2)}% vs max ${L.maxDrawdownPct}%`);
  }
  const violations = checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`);
  return { approved: violations.length === 0, violations, checks };
}

export function dailyLossPct(a: Account): number {
  if (!a.lastEquity || a.lastEquity <= 0) return 0;
  return Math.max(0, ((a.lastEquity - a.equity) / a.lastEquity) * 100);
}

export function drawdownPct(equity: number, peak: number | null): number {
  if (!peak || peak <= 0) return 0;
  return Math.max(0, ((peak - equity) / peak) * 100);
}

/** Account-level breach detection; result drives persistent halts. */
export function assessAccount(a: Account, peak: number | null, L: RiskLimits) {
  const dl = dailyLossPct(a);
  const dd = drawdownPct(a.equity, peak);
  const exposure = a.equity > 0 ? (a.longMarketValue / a.equity) * 100 : 0;
  return {
    dailyLossPct: dl,
    drawdownPct: dd,
    exposurePct: exposure,
    dailyLossBreached: dl >= L.maxDailyLossPct,
    drawdownBreached: dd >= L.maxDrawdownPct,
    exposureBreached: exposure > L.maxExposurePct + 0.5,
    marginInUse: a.cash < 0,
    shortPositions: a.shortMarketValue !== 0,
  };
}

/**
 * Deterministic position sizing: the smallest of
 *  - risk budget / stop distance
 *  - max position % of equity
 *  - remaining total exposure room
 *  - available cash (no margin)
 */
export function sizePosition(p: { equity: number; cash: number; currentExposure: number; price: number; stop: number; confidenceScale: number }, L: RiskLimits) {
  const riskPerShare = p.price - p.stop;
  if (riskPerShare <= 0 || p.price <= 0) return { qty: 0, reason: 'invalid stop' };
  const scale = Math.min(1, Math.max(0, p.confidenceScale));
  const byRisk = ((L.maxRiskPerTradePct / 100) * p.equity * scale) / riskPerShare;
  const byPosition = ((L.maxPositionPct / 100) * p.equity) / p.price;
  const byExposure = Math.max(0, (L.maxExposurePct / 100) * p.equity - p.currentExposure) / p.price;
  const byCash = Math.max(0, p.cash) / p.price;
  const qty = Math.floor(Math.min(byRisk, byPosition, byExposure, byCash));
  const binding = [
    ['risk per trade', byRisk],
    ['max position size', byPosition],
    ['total exposure', byExposure],
    ['available cash', byCash],
  ].sort((a, b) => (a[1] as number) - (b[1] as number))[0][0];
  return { qty: Math.max(0, qty), reason: `limited by ${binding}` };
}

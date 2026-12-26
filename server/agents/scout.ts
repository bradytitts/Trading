import { getDb, now } from '../db.js';
import type { Bar } from '../broker/types.js';
import type { ModeContext } from '../engine/context.js';
import { computeFeatures, type Features } from '../engine/indicators.js';
import { LEVERAGED_OR_INVERSE_ETFS } from '../engine/riskEngine.js';
import type { RiskLimits } from '../engine/state.js';
import { tradingDayET } from '../engine/state.js';
import { post } from './bus.js';
import { BASE_UNIVERSE, MARKET_PROXIES, SEARCH_TRADABLE } from './universe.js';

export interface Regime {
  label: 'risk_on' | 'neutral' | 'risk_off' | 'unknown';
  spyAbove200: boolean | null;
  spyAbove50: boolean | null;
  breadthAbove50Pct: number | null;
  spyVolAnnualPct: number | null;
  spyRoc20Pct: number | null;
  qqqAbove50: boolean | null;
  asOf: string | null;
  notes: string[];
}

export interface Candidate {
  symbol: string;
  score: number;
  features: Features;
  reasons: string[];
}

/** Drop today's (possibly incomplete) bar so signals use completed sessions only. */
export function completedBars(bars: Bar[]): Bar[] {
  const today = tradingDayET();
  return bars.filter((b) => tradingDayET(new Date(b.t)) < today);
}

export async function fetchUniverseBars(ctx: ModeContext, extra: string[] = []) {
  let actives: string[] = [];
  try {
    actives = await ctx.data.getMostActive(50);
  } catch {
    actives = [];
  }
  const symbols = [...new Set([...BASE_UNIVERSE, ...SEARCH_TRADABLE, ...actives, ...extra, ...MARKET_PROXIES])].filter((s) => !LEVERAGED_OR_INVERSE_ETFS.has(s));
  const start = new Date(Date.now() - 420 * 86_400_000);
  const raw = await ctx.data.getDailyBars(symbols, start);
  const bars: Record<string, Bar[]> = {};
  for (const [s, b] of Object.entries(raw)) bars[s] = completedBars(b);
  return { bars, activesCount: actives.length, requested: symbols.length };
}

export function assessRegime(bars: Record<string, Bar[]>, feats: Record<string, Features>): Regime {
  const spy = bars.SPY ? computeFeatures(bars.SPY) : null;
  const qqq = bars.QQQ ? computeFeatures(bars.QQQ) : null;
  const stocks = Object.entries(feats).filter(([s]) => !MARKET_PROXIES.includes(s));
  const withSma = stocks.filter(([, f]) => f.sma50 !== null);
  const breadth = withSma.length ? (withSma.filter(([, f]) => f.price > (f.sma50 as number)).length / withSma.length) * 100 : null;
  const notes: string[] = [];
  if (!spy) {
    return { label: 'unknown', spyAbove200: null, spyAbove50: null, breadthAbove50Pct: breadth, spyVolAnnualPct: null, spyRoc20Pct: null, qqqAbove50: null, asOf: null, notes: ['SPY data unavailable'] };
  }
  const above200 = spy.sma200 !== null ? spy.price > spy.sma200 : null;
  const above50 = spy.sma50 !== null ? spy.price > spy.sma50 : null;
  const vol = spy.vol20 !== null ? spy.vol20 * Math.sqrt(252) * 100 : null;
  let score = 0;
  if (above200) score += 2;
  else if (above200 === false) score -= 2;
  if (above50) score += 1;
  else if (above50 === false) score -= 1;
  if (breadth !== null) score += breadth > 60 ? 1 : breadth < 40 ? -1 : 0;
  if (vol !== null && vol > 30) {
    score -= 2;
    notes.push(`SPY realized volatility elevated (${vol.toFixed(0)}% annualized)`);
  }
  const label = score >= 2 ? 'risk_on' : score <= -2 ? 'risk_off' : 'neutral';
  return {
    label,
    spyAbove200: above200,
    spyAbove50: above50,
    breadthAbove50Pct: breadth,
    spyVolAnnualPct: vol,
    spyRoc20Pct: spy.roc20 !== null ? spy.roc20 * 100 : null,
    qqqAbove50: qqq && qqq.sma50 !== null ? qqq.price > qqq.sma50 : null,
    asOf: spy.lastBarDate,
    notes,
  };
}

/** Deterministic opportunity score (0-100). Transparent, reproducible, logged with its reasons. */
export function scoreCandidate(f: Features, spy: Features | null): { score: number; reasons: string[] } {
  let s = 50;
  const reasons: string[] = [];
  if (f.sma50 && f.sma200) {
    if (f.price > f.sma50 && f.sma50 > f.sma200) {
      s += 15;
      reasons.push('uptrend (price > SMA50 > SMA200)');
    } else if (f.price < f.sma200) {
      s -= 15;
      reasons.push('below SMA200');
    }
  }
  if (f.roc60 !== null) {
    const rel = spy?.roc60 != null ? f.roc60 - spy.roc60 : f.roc60;
    s += Math.max(-15, Math.min(15, rel * 100));
    reasons.push(`60d return ${(f.roc60 * 100).toFixed(1)}%${spy?.roc60 != null ? ` (${(rel * 100).toFixed(1)}% vs SPY)` : ''}`);
  }
  if (f.volumeRatio !== null && f.volumeRatio > 1.5) {
    s += 5;
    reasons.push(`volume ${f.volumeRatio.toFixed(1)}x average`);
  }
  if (f.rsi14 !== null) {
    if (f.rsi14 > 80) {
      s -= 10;
      reasons.push(`overbought RSI ${f.rsi14.toFixed(0)}`);
    } else if (f.rsi14 < 30) reasons.push(`oversold RSI ${f.rsi14.toFixed(0)}`);
  }
  if (f.atrPct !== null && f.atrPct > 0.05) {
    s -= 10;
    reasons.push(`high volatility (ATR ${(f.atrPct * 100).toFixed(1)}% of price)`);
  }
  if (f.distFrom52wHighPct !== null && f.distFrom52wHighPct > -5) {
    s += 5;
    reasons.push('near 52-week high');
  }
  return { score: Math.max(0, Math.min(100, Math.round(s))), reasons };
}

export async function runScout(ctx: ModeContext, cycleId: string, limits: RiskLimits, extraSymbols: string[] = []) {
  const { bars, activesCount, requested } = await fetchUniverseBars(ctx, extraSymbols);
  const feats: Record<string, Features> = {};
  for (const [s, b] of Object.entries(bars)) {
    const f = computeFeatures(b);
    if (f) feats[s] = f;
  }
  const regime = assessRegime(bars, feats);
  const spy = feats.SPY ?? null;
  const filteredOut: Record<string, string> = {};
  const candidates: Candidate[] = [];
  for (const [sym, f] of Object.entries(feats)) {
    if (MARKET_PROXIES.includes(sym)) continue;
    if (f.price < limits.minPrice) {
      filteredOut[sym] = `price $${f.price.toFixed(2)} < $${limits.minPrice}`;
      continue;
    }
    if ((f.avgDollarVolume20 ?? 0) < limits.minAvgDollarVolume) {
      filteredOut[sym] = 'insufficient liquidity';
      continue;
    }
    if ((bars[sym]?.length ?? 0) < 210) {
      filteredOut[sym] = 'insufficient price history';
      continue;
    }
    const { score, reasons } = scoreCandidate(f, spy);
    candidates.push({ symbol: sym, score, features: f, reasons });
  }
  candidates.sort((a, b) => b.score - a.score);
  const missing = requested - Object.keys(bars).length;
  getDb()
    .prepare('INSERT INTO scans(mode, cycle_id, ts, regime, results, universe_size) VALUES (?,?,?,?,?,?)')
    .run(ctx.mode, cycleId, now(), JSON.stringify(regime), JSON.stringify({ candidates: candidates.slice(0, 60), filteredOut }), Object.keys(feats).length);
  post(ctx.mode, cycleId, 'scout', 'observation',
    `Scanned ${Object.keys(feats).length} stocks (${activesCount} from most-active screener${missing > 0 ? `, ${missing} had no data` : ''}). ${candidates.length} passed filters. Market regime: ${regime.label.replace('_', '-')}. Top: ${candidates.slice(0, 5).map((c) => `${c.symbol} (${c.score})`).join(', ') || 'none'}.`,
    { regime, top: candidates.slice(0, 10).map((c) => ({ symbol: c.symbol, score: c.score, reasons: c.reasons })) });
  return { regime, candidates, bars, features: feats };
}

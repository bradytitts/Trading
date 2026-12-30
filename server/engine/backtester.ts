import type { Bar } from '../broker/types.js';
import { atrSeries } from './indicators.js';
import { TEMPLATES } from './strategies.js';
import { PARTNER } from '../agents/universe.js';
import type { AltSeries } from '../data/altdata.js';

export interface Costs {
  slippageBps: number; // applied to every fill, against us
  commissionPerShare: number;
  secFeeRate: number; // fraction of sell notional (regulatory fee)
}

export interface BtTrade {
  symbol: string;
  entryDate: string;
  exitDate: string;
  entry: number;
  exit: number;
  ret: number; // net return incl. costs
  bars: number;
  reason: 'stop' | 'trail' | 'target' | 'time' | 'signal' | 'end';
}

export interface SegmentStats {
  trades: number;
  winRate: number;
  avgReturnPct: number;
  expectancyPct: number;
  profitFactor: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  sharpe: number; // trade-based, annualized approximation
  avgBarsHeld: number;
  exposureNote: string;
}

export interface BacktestResult {
  symbols: string[];
  start: string | null;
  end: string | null;
  splitDate: string | null;
  inSample: SegmentStats;
  outSample: SegmentStats;
  equityCurve: { t: string; equity: number; segment: 'in' | 'out' }[];
  sampleTrades: BtTrade[];
  qualified: boolean;
  reasons: string[];
  overfitWarnings: string[];
  robustness?: Robustness;
}

export interface Robustness {
  periods: { from: string; to: string; trades: number; returnPct: number }[];
  profitablePeriods: number;
  neighbors: { change: string; oosProfitFactor: number; oosTrades: number }[];
  neighborPassRate: number;
}

export const ROBUSTNESS = {
  periods: 3, // out-of-sample period is split into this many slices
  minProfitablePeriods: 2,
  paramShift: 0.2, // each parameter nudged by +/-20%
  minNeighborPassRate: 0.6, // share of nudged variants that must keep OOS profit factor >= 1
}

export const QUALIFICATION = {
  minOosTrades: 15,
  minOosProfitFactor: 1.15,
  minOosExpectancyPct: 0.05,
  maxOosDrawdownPct: 20,
  minIsTrades: 20,
  minIsProfitFactor: 1.05,
  maxIsOosPfRatio: 2.0, // IS PF more than 2x OOS PF => likely overfit
};

/** Trailing-stop rule shared by the backtester and the live Portfolio Manager. */
export function trailingStop(highWater: number, riskPerShare: number) {
  return highWater - riskPerShare;
}

/** Per-trade capital fraction used to build the illustrative equity curve. */
const ALLOCATION = 0.1;

function simulateSymbol(symbol: string, bars: Bar[], templateId: string, p: Record<string, number>, costs: Costs, peer?: Bar[], alt?: AltSeries): BtTrade[] {
  const t = TEMPLATES[templateId];
  const sig = t.signals(bars, p, peer, alt);
  const exitSig = t.exitSignals?.(bars, p, peer, alt) ?? null;
  const atr = atrSeries(bars, 14);
  const trades: BtTrade[] = [];
  const slip = costs.slippageBps / 10_000;
  let i = 0;
  while (i < bars.length - 1) {
    if (!sig[i] || atr[i] === null) {
      i++;
      continue;
    }
    // Signal at close of bar i -> enter at next open (no look-ahead).
    const e = i + 1;
    const entry = bars[e].o * (1 + slip);
    const a = atr[i] as number;
    const initialStop = bars[i].c - p.stopAtr * a;
    const R = p.stopAtr * a; // initial risk per share
    let stop = initialStop;
    const target = bars[i].c + p.targetAtr * a;
    let exit: number | null = null;
    let reason: BtTrade['reason'] = 'end';
    let highWater = entry;
    let j = e;
    for (; j < bars.length; j++) {
      const b = bars[j];
      // Strategy exit rule fired at the previous close -> exit at this open (no look-ahead).
      if (exitSig && j > e && exitSig[j - 1]) {
        exit = b.o;
        reason = 'signal';
        break;
      }
      const stopReason = stop > initialStop ? 'trail' : 'stop';
      if (j > e && b.o <= stop) {
        exit = b.o; // gapped through the stop
        reason = stopReason;
        break;
      }
      // Conservative: if both stop and target are inside the bar, assume the stop hit first.
      if (b.l <= stop) {
        exit = Math.min(stop, b.o);
        reason = stopReason;
        break;
      }
      if (b.h >= target) {
        exit = j > e && b.o > target ? b.o : target;
        reason = 'target';
        break;
      }
      if (j - e + 1 >= p.maxHoldDays) {
        exit = b.c;
        reason = 'time';
        break;
      }
      // Trailing stop (same rule as live trading): once the close is 1R above entry,
      // the stop follows the highest close at a distance of 1R. It only moves up,
      // and only takes effect from the next bar (no look-ahead).
      highWater = Math.max(highWater, b.c);
      if (highWater >= entry + R) stop = Math.max(stop, trailingStop(highWater, R));
    }
    if (exit === null) {
      j = bars.length - 1;
      exit = bars[j].c;
      reason = 'end';
    }
    const exitNet = exit * (1 - slip);
    const perShareCost = costs.commissionPerShare * 2 + exitNet * costs.secFeeRate;
    const ret = (exitNet - entry - perShareCost) / entry;
    trades.push({ symbol, entryDate: bars[e].t, exitDate: bars[j].t, entry, exit: exitNet, ret, bars: j - e + 1, reason });
    i = j + 1; // one position per symbol at a time
  }
  return trades;
}

export function segmentStats(trades: BtTrade[]): { stats: SegmentStats; curve: { t: string; equity: number }[] } {
  const sorted = [...trades].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  let eq = 1,
    peak = 1,
    mdd = 0;
  const curve: { t: string; equity: number }[] = [];
  for (const tr of sorted) {
    eq *= 1 + ALLOCATION * tr.ret;
    peak = Math.max(peak, eq);
    mdd = Math.max(mdd, 1 - eq / peak);
    curve.push({ t: tr.exitDate, equity: eq });
  }
  const n = trades.length;
  const wins = trades.filter((t) => t.ret > 0);
  const grossWin = wins.reduce((s, t) => s + t.ret, 0);
  const grossLoss = -trades.filter((t) => t.ret <= 0).reduce((s, t) => s + t.ret, 0);
  const mean = n ? trades.reduce((s, t) => s + t.ret, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(trades.reduce((s, t) => s + (t.ret - mean) ** 2, 0) / (n - 1)) : 0;
  const avgBars = n ? trades.reduce((s, t) => s + t.bars, 0) / n : 0;
  const tradesPerYear = avgBars > 0 ? 252 / avgBars : 0;
  return {
    stats: {
      trades: n,
      winRate: n ? wins.length / n : 0,
      avgReturnPct: mean * 100,
      expectancyPct: mean * 100,
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0,
      totalReturnPct: (eq - 1) * 100,
      maxDrawdownPct: mdd * 100,
      sharpe: sd > 0 ? (mean / sd) * Math.sqrt(Math.min(tradesPerYear, 252)) : 0,
      avgBarsHeld: avgBars,
      exposureNote: `Equity curve assumes ${ALLOCATION * 100}% of capital per trade, trades compounded in exit order.`,
    },
    curve,
  };
}

/**
 * Walk-forward style split: the first 70% of the calendar period is in-sample,
 * the last 30% is out-of-sample. Only the out-of-sample segment decides qualification,
 * together with overfitting checks against the in-sample results.
 */
export function runBacktest(templateId: string, params: Record<string, number>, barsBySymbol: Record<string, Bar[]>, costs: Costs, oosFraction = 0.3, alt?: Record<string, AltSeries>): BacktestResult {
  const tpl = TEMPLATES[templateId];
  const symbols = Object.keys(barsBySymbol).filter((s) => barsBySymbol[s].length > 260 && (!tpl.universe || tpl.universe.includes(s)) && (!tpl.needsPeer || barsBySymbol[PARTNER[s]]?.length));
  const allDates = symbols.flatMap((s) => [barsBySymbol[s][0].t, barsBySymbol[s][barsBySymbol[s].length - 1].t]).sort();
  const start = allDates[0] ?? null;
  const end = allDates[allDates.length - 1] ?? null;
  let splitDate: string | null = null;
  if (start && end) {
    const s = Date.parse(start),
      e = Date.parse(end);
    splitDate = new Date(s + (e - s) * (1 - oosFraction)).toISOString();
  }
  const all: BtTrade[] = [];
  for (const sym of symbols) all.push(...simulateSymbol(sym, barsBySymbol[sym], templateId, params, costs, tpl.needsPeer ? barsBySymbol[PARTNER[sym]] : undefined, alt?.[sym]));
  const isTrades = splitDate ? all.filter((t) => t.entryDate < splitDate!) : all;
  const oosTrades = splitDate ? all.filter((t) => t.entryDate >= splitDate!) : [];
  const is = segmentStats(isTrades);
  const oos = segmentStats(oosTrades);

  const reasons: string[] = [];
  const overfit: string[] = [];
  const Q = QUALIFICATION;
  const o = oos.stats,
    i = is.stats;
  if (o.trades < Q.minOosTrades) reasons.push(`Only ${o.trades} out-of-sample trades (need ${Q.minOosTrades}) — not statistically meaningful`);
  if (o.profitFactor < Q.minOosProfitFactor) reasons.push(`Out-of-sample profit factor ${o.profitFactor.toFixed(2)} < ${Q.minOosProfitFactor}`);
  if (o.expectancyPct < Q.minOosExpectancyPct) reasons.push(`Out-of-sample expectancy ${o.expectancyPct.toFixed(2)}% per trade after costs is too low`);
  if (o.maxDrawdownPct > Q.maxOosDrawdownPct) reasons.push(`Out-of-sample drawdown ${o.maxDrawdownPct.toFixed(1)}% too large`);
  if (i.trades < Q.minIsTrades) reasons.push(`Only ${i.trades} in-sample trades (need ${Q.minIsTrades})`);
  if (i.profitFactor < Q.minIsProfitFactor) reasons.push(`In-sample profit factor ${i.profitFactor.toFixed(2)} < ${Q.minIsProfitFactor}`);
  if (o.profitFactor > 0 && i.profitFactor / o.profitFactor > Q.maxIsOosPfRatio)
    overfit.push(`In-sample PF (${i.profitFactor.toFixed(2)}) is more than ${Q.maxIsOosPfRatio}x out-of-sample PF (${o.profitFactor.toFixed(2)}): likely overfit`);
  if (o.trades > 0 && o.winRate > 0.85) overfit.push('Out-of-sample win rate above 85% is suspicious; check for data issues');
  const symbolsWithTrades = new Set(oosTrades.map((t) => t.symbol)).size;
  if (o.trades > 0 && symbolsWithTrades < 3) overfit.push(`Out-of-sample profits concentrated in ${symbolsWithTrades} symbol(s)`);

  const curve = [
    ...is.curve.map((p) => ({ ...p, segment: 'in' as const })),
    ...oos.curve.map((p) => ({ t: p.t, equity: (is.curve.at(-1)?.equity ?? 1) * p.equity, segment: 'out' as const })),
  ];
  return {
    symbols,
    start,
    end,
    splitDate,
    inSample: i,
    outSample: o,
    equityCurve: curve,
    sampleTrades: oosTrades.slice(-25),
    qualified: reasons.length === 0 && overfit.length === 0,
    reasons,
    overfitWarnings: overfit,
  };
}

/**
 * Robustness checks against overfitting (no look-ahead, no extra data cost):
 *  1. Consistency: the out-of-sample period is split into slices; most must be profitable,
 *     so one lucky streak can't carry the result.
 *  2. Parameter stability: every parameter is nudged up and down; a real edge survives small
 *     changes, a curve-fitted one collapses.
 */
export function evaluateStrategy(
  templateId: string,
  params: Record<string, number>,
  barsBySymbol: Record<string, Bar[]>,
  costs: Costs,
  sanitize: (raw: Record<string, number>) => Record<string, number> | null,
  alt?: Record<string, AltSeries>,
): BacktestResult {
  const base = runBacktest(templateId, params, barsBySymbol, costs, 0.3, alt);
  const tpl = TEMPLATES[templateId];
  // Same symbols and inputs as runBacktest (incl. the partner stock for pairs).
  const oosTrades = base.splitDate
    ? base.symbols.flatMap((s) => simulateSymbol(s, barsBySymbol[s], templateId, params, costs, tpl.needsPeer ? barsBySymbol[PARTNER[s]] : undefined, alt?.[s])).filter((t) => t.entryDate >= base.splitDate!)
    : [];
  const periods: Robustness['periods'] = [];
  if (base.splitDate && base.end) {
    const a = Date.parse(base.splitDate), b = Date.parse(base.end);
    for (let k = 0; k < ROBUSTNESS.periods; k++) {
      const from = new Date(a + ((b - a) * k) / ROBUSTNESS.periods).toISOString();
      const to = new Date(a + ((b - a) * (k + 1)) / ROBUSTNESS.periods).toISOString();
      const ts = oosTrades.filter((t) => t.entryDate >= from && (k === ROBUSTNESS.periods - 1 ? true : t.entryDate < to));
      periods.push({ from, to, trades: ts.length, returnPct: ts.reduce((x, t) => x + t.ret, 0) * 100 });
    }
  }
  const profitablePeriods = periods.filter((p) => p.returnPct > 0).length;
  const neighbors: Robustness['neighbors'] = [];
  for (const key of Object.keys(params)) {
    for (const dir of [-1, 1]) {
      const variant = sanitize({ ...params, [key]: params[key] * (1 + dir * ROBUSTNESS.paramShift) });
      if (!variant || variant[key] === params[key]) continue; // clamped to the same value: not informative
      const r = runBacktest(templateId, variant, barsBySymbol, costs, 0.3, alt);
      neighbors.push({ change: `${key} ${dir > 0 ? '+' : '-'}${ROBUSTNESS.paramShift * 100}% (${variant[key]})`, oosProfitFactor: r.outSample.profitFactor, oosTrades: r.outSample.trades });
    }
  }
  const neighborPassRate = neighbors.length ? neighbors.filter((n) => n.oosProfitFactor >= 1).length / neighbors.length : 1;
  const overfit = [...base.overfitWarnings];
  if (base.outSample.trades >= QUALIFICATION.minOosTrades && profitablePeriods < ROBUSTNESS.minProfitablePeriods)
    overfit.push(`Only ${profitablePeriods} of ${ROBUSTNESS.periods} out-of-sample periods were profitable: results depend on one lucky stretch`);
  if (neighbors.length && neighborPassRate < ROBUSTNESS.minNeighborPassRate)
    overfit.push(`Fragile parameters: only ${Math.round(neighborPassRate * 100)}% of nearby settings stay profitable (need ${ROBUSTNESS.minNeighborPassRate * 100}%)`);
  return {
    ...base,
    overfitWarnings: overfit,
    qualified: base.reasons.length === 0 && overfit.length === 0,
    robustness: { periods, profitablePeriods, neighbors, neighborPassRate },
  };
}

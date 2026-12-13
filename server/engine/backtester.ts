import type { Bar } from '../broker/types.js';
import { atrSeries } from './indicators.js';
import { TEMPLATES } from './strategies.js';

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
  reason: 'stop' | 'target' | 'time' | 'end';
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

/** Per-trade capital fraction used to build the illustrative equity curve. */
const ALLOCATION = 0.1;

function simulateSymbol(symbol: string, bars: Bar[], templateId: string, p: Record<string, number>, costs: Costs): BtTrade[] {
  const t = TEMPLATES[templateId];
  const sig = t.signals(bars, p);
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
    const stop = bars[i].c - p.stopAtr * a;
    const target = bars[i].c + p.targetAtr * a;
    let exit: number | null = null;
    let reason: BtTrade['reason'] = 'end';
    let j = e;
    for (; j < bars.length; j++) {
      const b = bars[j];
      if (j > e && b.o <= stop) {
        exit = b.o; // gapped through the stop
        reason = 'stop';
        break;
      }
      // Conservative: if both stop and target are inside the bar, assume the stop hit first.
      if (b.l <= stop) {
        exit = Math.min(stop, b.o);
        reason = 'stop';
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
export function runBacktest(templateId: string, params: Record<string, number>, barsBySymbol: Record<string, Bar[]>, costs: Costs, oosFraction = 0.3): BacktestResult {
  const symbols = Object.keys(barsBySymbol).filter((s) => barsBySymbol[s].length > 260);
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
  for (const sym of symbols) all.push(...simulateSymbol(sym, barsBySymbol[sym], templateId, params, costs));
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

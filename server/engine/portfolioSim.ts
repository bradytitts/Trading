import type { Account, Bar, Position } from '../broker/types.js';
import { atrSeries } from './indicators.js';
import { evaluateOrder, sizePosition, type RiskState } from './riskEngine.js';
import type { RiskLimits } from './state.js';
import { rsi2Series, TEMPLATES } from './strategies.js';
import { trailingStop, type Costs } from './backtester.js';
import { PARTNER } from '../agents/universe.js';
import { combinedScore, overlayBlocks, type AltSeries, type Overlay } from '../data/altdata.js';

/**
 * Portfolio-level backtest that runs every simulated order through the SAME risk engine
 * code used for real orders (sizePosition + evaluateOrder): position size, total exposure,
 * open positions, risk per trade, entries per day, no margin, minimum price, liquidity,
 * daily-loss and drawdown limits.
 *
 * Timing (no look-ahead): signals use the close of day D-1; entries fill at the open of day D.
 * Exits: strategy exit rule (signal at D-1 close → exit at D open), stop, target, time limit,
 * trailing stop. When more stocks signal than there is room for, the most oversold
 * (lowest RSI(2)) go first.
 */

export interface SimOptions {
  limits: RiskLimits;
  costs: Costs;
  startingEquity: number;
  /** Entries only on/after this date (YYYY-MM-DD). Earlier bars are used for indicator warm-up. */
  tradeFrom?: string;
  /** No new entries after this date. */
  tradeTo?: string;
  /**
   * Live trading requires you to review and reset after a drawdown halt. The backtest
   * assumes you do that after this many trading days (new entries blocked meanwhile).
   */
  haltResetDays: number;
  /** Research data per symbol (insider purchases, quality, short selling), point-in-time. */
  alt?: Record<string, AltSeries>;
  /** Data filters and ranking the strategy is tested with. */
  overlay?: Overlay | null;
}

export interface SimTrade {
  symbol: string;
  entryDate: string;
  exitDate: string;
  qty: number;
  entry: number;
  exit: number;
  ret: number; // after costs, fraction of position
  pnl: number; // dollars after costs
  bars: number;
  reason: 'stop' | 'trail' | 'target' | 'time' | 'signal' | 'end' | 'delisted';
}

export interface SimStats {
  trades: number;
  expectancyPct: number; // average return per trade after costs (% of position)
  profitFactor: number; // gross $ profit / gross $ loss after costs
  winRate: number; // shown for information only; never used for ranking
  tStat: number; // mean trade return / standard error
  totalReturnPct: number;
  cagrPct: number;
  maxDrawdownPct: number; // portfolio equity, peak to trough
  avgExposurePct: number;
  years: number;
  drawdownHalts: number;
  dailyLossBlocks: number;
  signals: number;
  skipped: Record<string, number>;
  delistedExits: number;
}

export interface SimResult {
  stats: SimStats;
  equityCurve: { t: string; equity: number }[];
  trades: SimTrade[];
  halts: { date: string; drawdownPct: number }[];
  symbolsTraded: string[];
  start: string | null;
  end: string | null;
}

const day = (t: string) => t.slice(0, 10);

interface Prepared {
  bars: Bar[];
  idx: Map<string, number>;
  sig: boolean[];
  exitSig: boolean[] | null;
  atr: (number | null)[];
  rsi2: (number | null)[];
  adv: (number | null)[]; // average dollar volume of the 20 bars ending at i
  lastDate: string;
}

function prepare(templateId: string, p: Record<string, number>, barsBySymbol: Record<string, Bar[]>, alt?: Record<string, AltSeries>): Record<string, Prepared> {
  const t = TEMPLATES[templateId];
  const out: Record<string, Prepared> = {};
  for (const [sym, bars] of Object.entries(barsBySymbol)) {
    if (!bars?.length) continue;
    if (t.universe && !t.universe.includes(sym)) continue;
    const peer = t.needsPeer ? barsBySymbol[PARTNER[sym]] : undefined;
    if (t.needsPeer && !peer?.length) continue;
    const adv: (number | null)[] = new Array(bars.length).fill(null);
    let s = 0;
    for (let i = 0; i < bars.length; i++) {
      s += bars[i].c * bars[i].v;
      if (i >= 20) s -= bars[i - 20].c * bars[i - 20].v;
      if (i >= 19) adv[i] = s / 20;
    }
    out[sym] = {
      bars,
      idx: new Map(bars.map((b, i) => [day(b.t), i])),
      sig: t.signals(bars, p, peer, alt?.[sym]),
      exitSig: t.exitSignals?.(bars, p, peer, alt?.[sym]) ?? null,
      atr: atrSeries(bars, 14),
      rsi2: rsi2Series(bars),
      adv,
      lastDate: day(bars[bars.length - 1].t),
    };
  }
  return out;
}

interface Open {
  symbol: string;
  qty: number;
  entry: number;
  entryDate: string;
  entryI: number;
  stop: number;
  initialStop: number;
  R: number;
  target: number;
  highWater: number;
  lastClose: number;
  held: number;
}

export function simulatePortfolio(templateId: string, params: Record<string, number>, barsBySymbol: Record<string, Bar[]>, o: SimOptions): SimResult {
  const L = o.limits;
  const slip = o.costs.slippageBps / 10_000;
  const data = prepare(templateId, params, barsBySymbol, o.alt);
  const syms = Object.keys(data);
  const calendar = [...new Set(syms.flatMap((s) => data[s].bars.map((b) => day(b.t))))].sort();

  let cash = o.startingEquity;
  const open = new Map<string, Open>();
  const trades: SimTrade[] = [];
  const halts: SimResult['halts'] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
  const curve: { t: string; equity: number }[] = [];
  let peak = o.startingEquity;
  let prevEquity = o.startingEquity;
  let haltUntil = -1;
  let signals = 0;
  let dailyLossBlocks = 0;
  let exposureSum = 0;
  let exposureDays = 0;
  let maxDd = 0;
  let curvePeak = o.startingEquity;

  const close = (pos: Open, price: number, date: string, reason: SimTrade['reason']) => {
    const exitNet = price * (1 - slip);
    const fees = o.costs.commissionPerShare * pos.qty + exitNet * pos.qty * o.costs.secFeeRate;
    cash += exitNet * pos.qty - fees;
    const pnl = (exitNet - pos.entry) * pos.qty - fees - o.costs.commissionPerShare * pos.qty;
    trades.push({ symbol: pos.symbol, entryDate: pos.entryDate, exitDate: date, qty: pos.qty, entry: pos.entry, exit: exitNet, ret: pnl / (pos.entry * pos.qty), pnl, bars: pos.held + 1, reason });
    open.delete(pos.symbol);
  };

  /** Intraday checks after the open; returns true if the position was closed. */
  const intraday = (pos: Open, b: Bar, date: string, entryDay: boolean) => {
    const stopReason = pos.stop > pos.initialStop ? 'trail' : 'stop';
    if (!entryDay && b.o <= pos.stop) return close(pos, b.o, date, stopReason), true;
    if (b.l <= pos.stop) return close(pos, Math.min(pos.stop, b.o), date, stopReason), true;
    if (b.h >= pos.target) return close(pos, !entryDay && b.o > pos.target ? b.o : pos.target, date, 'target'), true;
    if (pos.held + 1 >= params.maxHoldDays) return close(pos, b.c, date, 'time'), true;
    pos.held++;
    pos.lastClose = b.c;
    pos.highWater = Math.max(pos.highWater, b.c);
    if (pos.highWater >= pos.entry + pos.R) pos.stop = Math.max(pos.stop, trailingStop(pos.highWater, pos.R));
    return false;
  };

  for (let k = 0; k < calendar.length; k++) {
    const d = calendar[k];
    // ---- 1. Manage open positions at the open / during the day ----
    for (const pos of [...open.values()]) {
      const P = data[pos.symbol];
      const i = P.idx.get(d);
      if (i === undefined) {
        if (d > P.lastDate) close(pos, pos.lastClose, P.lastDate, 'delisted'); // stopped trading
        continue;
      }
      const b = P.bars[i];
      if (P.exitSig && i - 1 >= pos.entryI && P.exitSig[i - 1]) {
        close(pos, b.o, d, 'signal');
        continue;
      }
      intraday(pos, b, d, false);
    }

    // ---- 2. New entries at the open ----
    const canTrade = (!o.tradeFrom || d >= o.tradeFrom) && (!o.tradeTo || d <= o.tradeTo);
    if (canTrade) {
      const cands: { sym: string; i: number; rank: number }[] = [];
      for (const sym of syms) {
        if (open.has(sym)) continue;
        const P = data[sym];
        const i = P.idx.get(d);
        if (i === undefined || i < 1 || !P.sig[i - 1] || P.atr[i - 1] === null) continue;
        const blocked = overlayBlocks(o.overlay, o.alt?.[sym], i - 1);
        if (blocked) {
          skip(blocked);
          continue;
        }
        const a = o.alt?.[sym];
        const rank =
          o.overlay?.ranking === 'combined'
            ? -combinedScore({ rsi2: P.rsi2[i - 1], buyers30: a?.buyers30[i - 1] ?? 0, qualityOk: a?.qualityOk[i - 1] ?? null, shortPct: a?.shortPct[i - 1] ?? null }).total
            : (P.rsi2[i - 1] ?? 101);
        cands.push({ sym, i, rank });
      }
      signals += cands.length;
      cands.sort((a, b) => a.rank - b.rank);
      if (cands.length) {
        const priceAtOpen = (pos: Open) => {
          const P = data[pos.symbol];
          const i = P.idx.get(d);
          return i === undefined ? pos.lastClose : P.bars[i].o;
        };
        const openEquity = () => cash + [...open.values()].reduce((a, p) => a + p.qty * priceAtOpen(p), 0);
        const eq0 = openEquity();
        if (k < haltUntil) {
          for (let n = 0; n < cands.length; n++) skip('drawdown halt (waiting for reset)');
        } else if (prevEquity > 0 && ((prevEquity - eq0) / prevEquity) * 100 >= L.maxDailyLossPct) {
          dailyLossBlocks++;
          for (let n = 0; n < cands.length; n++) skip('daily loss limit');
        } else {
          let entriesToday = 0;
          for (const c of cands) {
            const P = data[c.sym];
            const b = P.bars[c.i];
            const a = P.atr[c.i - 1] as number;
            const prevC = P.bars[c.i - 1].c;
            const stop = prevC - params.stopAtr * a;
            const price = b.o;
            if (!(stop > 0 && stop < price)) {
              skip('opened below the stop');
              continue;
            }
            const equity = openEquity();
            const positions: Position[] = [...open.values()].map((p) => {
              const px = priceAtOpen(p);
              return { symbol: p.symbol, qty: p.qty, side: 'long', avgEntryPrice: p.entry, currentPrice: px, marketValue: px * p.qty, unrealizedPl: 0, unrealizedPlpc: 0, changeToday: 0, assetClass: 'us_equity' };
            });
            const exposure = positions.reduce((s, p) => s + p.marketValue, 0);
            const sz = sizePosition({ equity, cash, currentExposure: exposure, price, stop, confidenceScale: 1 }, L);
            if (sz.qty < 1) {
              skip(`size rounds to 0 shares (${sz.reason})`);
              continue;
            }
            const account: Account = { accountNumber: 'SIM', status: 'ACTIVE', currency: 'USD', cash, buyingPower: cash, equity, lastEquity: prevEquity, longMarketValue: exposure, shortMarketValue: 0, multiplier: 1, tradingBlocked: false, accountBlocked: false, patternDayTrader: false, daytradeCount: 0 };
            const state: RiskState = { mode: 'paper', account, positions, openBuyOrderNotional: 0, openOrderSymbols: [], entriesToday, halted: false, haltReasons: [], peakEquity: peak };
            const dec = evaluateOrder({ mode: 'paper', symbol: c.sym, side: 'buy', qty: sz.qty, price, stopPrice: stop, avgDollarVolume: P.adv[c.i - 1], purpose: 'entry' }, state, L);
            if (!dec.approved) {
              skip(dec.violations[0].split(':')[0]);
              continue;
            }
            const fill = price * (1 + slip);
            cash -= fill * sz.qty + o.costs.commissionPerShare * sz.qty;
            const pos: Open = { symbol: c.sym, qty: sz.qty, entry: fill, entryDate: d, entryI: c.i, stop, initialStop: stop, R: params.stopAtr * a, target: prevC + params.targetAtr * a, highWater: fill, lastClose: b.c, held: 0 };
            open.set(c.sym, pos);
            entriesToday++;
            intraday(pos, b, d, true);
          }
        }
      }
    }

    // ---- 3. Close: mark to market, drawdown halt ----
    for (const pos of open.values()) {
      const i = data[pos.symbol].idx.get(d);
      if (i !== undefined) pos.lastClose = data[pos.symbol].bars[i].c;
    }
    const mv = [...open.values()].reduce((a, p) => a + p.qty * p.lastClose, 0);
    const equity = cash + mv;
    if (k === haltUntil) peak = equity; // you reviewed and reset the peak
    peak = Math.max(peak, equity);
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd >= L.maxDrawdownPct && k >= haltUntil) {
      halts.push({ date: d, drawdownPct: dd });
      haltUntil = k + o.haltResetDays + 1;
    }
    if (!o.tradeFrom || d >= o.tradeFrom) {
      curve.push({ t: d, equity });
      curvePeak = Math.max(curvePeak, equity);
      maxDd = Math.max(maxDd, curvePeak > 0 ? ((curvePeak - equity) / curvePeak) * 100 : 0);
      exposureSum += equity > 0 ? mv / equity : 0;
      exposureDays++;
    }
    prevEquity = equity;
  }
  const lastDay = calendar[calendar.length - 1];
  for (const pos of [...open.values()]) close(pos, pos.lastClose, lastDay, 'end');

  const n = trades.length;
  const rets = trades.map((t) => t.ret);
  const mean = n ? rets.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const gw = trades.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
  const gl = -trades.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
  const finalEq = curve.at(-1)?.equity ?? o.startingEquity;
  const years = curve.length > 1 ? (Date.parse(curve.at(-1)!.t) - Date.parse(curve[0].t)) / (365.25 * 86_400_000) : 0;
  return {
    stats: {
      trades: n,
      expectancyPct: mean * 100,
      profitFactor: gl > 0 ? gw / gl : gw > 0 ? 99 : 0,
      winRate: n ? trades.filter((t) => t.pnl > 0).length / n : 0,
      tStat: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0,
      totalReturnPct: (finalEq / o.startingEquity - 1) * 100,
      cagrPct: years > 0 && finalEq > 0 ? ((finalEq / o.startingEquity) ** (1 / years) - 1) * 100 : 0,
      maxDrawdownPct: maxDd,
      avgExposurePct: exposureDays ? (exposureSum / exposureDays) * 100 : 0,
      years,
      drawdownHalts: halts.length,
      dailyLossBlocks,
      signals,
      skipped,
      delistedExits: trades.filter((t) => t.reason === 'delisted').length,
    },
    equityCurve: curve,
    trades,
    halts,
    symbolsTraded: [...new Set(trades.map((t) => t.symbol))],
    start: curve[0]?.t ?? null,
    end: curve.at(-1)?.t ?? null,
  };
}

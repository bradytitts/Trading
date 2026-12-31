import type { Bar } from '../broker/types.js';
import type { RiskLimits } from './state.js';
import type { Costs } from './backtester.js';
import type { SimStats } from './portfolioSim.js';

/**
 * ICT "Silver Bullet" (2022 mentorship), long side only, on QQQ (stand-in for NQ futures)
 * and SPY (stand-in for ES), written as exact rules so it can be tested:
 *
 *  Window: setups must arm and fill between 10:00 and 11:00 New York time.
 *  1. Sweep of sell-side liquidity: a bar starting at/after 10:00 trades below the session low
 *     so far (stops resting under the morning's lows get taken).
 *  2. Displacement + market structure shift: a strong up bar (body >= the average bar range of
 *     the last 20 bars) closes above the highest high of the 5 bars before the sweep low.
 *  3. Fair value gap: three bars (d-1, d, d+1) inside that up-leg where bar d+1's low is above
 *     bar d-1's high.
 *  4. Entry: a limit buy at the top of the gap. Stop: 1 cent below the sweep low.
 *     Target: buy-side liquidity, the session high before the setup. Taken only if the
 *     target is at least `minRR` times the risk away.
 *  5. Exit at the stop, the target, or 15:55 (never held overnight). If stop and target
 *     are both touched in the same bar, the stop is assumed (conservative).
 *  One attempt per symbol per day: once armed, the setup fills or is cancelled (at 11:00,
 *  or if price reaches the target first).
 */

export const SB_SYMBOLS = ['QQQ', 'SPY'];
export const SB_WINDOW = { start: 600, end: 660, flatten: 955, open: 570, close: 960 }; // minutes after midnight, New York

export interface SbParams {
  timeframe: number; // minutes per bar: 1 or 5
  minRR: number; // target distance / risk, at least
}

/** One symbol's regular-hours bars for one New York day, in compact arrays. */
export interface DayBars {
  date: string; // YYYY-MM-DD (New York)
  m: Int16Array; // minute of day (New York) at bar start
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
}

/* ---------------- New York time ---------------- */

const offsetCache = new Map<string, number>();
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Minutes to add to UTC to get New York time on that UTC date (DST-aware). */
function nyOffset(utcDate: string): number {
  let off = offsetCache.get(utcDate);
  if (off === undefined) {
    const probe = new Date(`${utcDate}T16:00:00Z`); // midday in New York, never near a DST switch hour
    const parts = Object.fromEntries(nyFmt.formatToParts(probe).map((p) => [p.type, p.value]));
    off = (Number(parts.hour) % 24) * 60 + Number(parts.minute) - 16 * 60;
    offsetCache.set(utcDate, off);
  }
  return off;
}

export function nyTime(iso: string): { date: string; minute: number } {
  const ms = Date.parse(iso);
  const off = nyOffset(new Date(ms).toISOString().slice(0, 10));
  const local = new Date(ms + off * 60_000);
  return { date: local.toISOString().slice(0, 10), minute: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

/** Group 1-minute bars into regular-hours days. */
export function toDays(bars: Bar[]): DayBars[] {
  const groups = new Map<string, { m: number; b: Bar }[]>();
  for (const b of bars) {
    const t = nyTime(b.t);
    if (t.minute < SB_WINDOW.open || t.minute >= SB_WINDOW.close) continue;
    let g = groups.get(t.date);
    if (!g) groups.set(t.date, (g = []));
    g.push({ m: t.minute, b });
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, g]) => ({
    date,
    m: Int16Array.from(g.map((x) => x.m)),
    o: Float64Array.from(g.map((x) => x.b.o)),
    h: Float64Array.from(g.map((x) => x.b.h)),
    l: Float64Array.from(g.map((x) => x.b.l)),
    c: Float64Array.from(g.map((x) => x.b.c)),
  }));
}

/** Combine 1-minute bars into `tf`-minute bars aligned to 9:30. */
export function aggregate(d: DayBars, tf: number): DayBars {
  if (tf <= 1) return d;
  const m: number[] = [], o: number[] = [], h: number[] = [], l: number[] = [], c: number[] = [];
  for (let i = 0; i < d.m.length; i++) {
    const bucket = SB_WINDOW.open + Math.floor((d.m[i] - SB_WINDOW.open) / tf) * tf;
    const k = m.length - 1;
    if (k >= 0 && m[k] === bucket) {
      h[k] = Math.max(h[k], d.h[i]);
      l[k] = Math.min(l[k], d.l[i]);
      c[k] = d.c[i];
    } else {
      m.push(bucket); o.push(d.o[i]); h.push(d.h[i]); l.push(d.l[i]); c.push(d.c[i]);
    }
  }
  return { date: d.date, m: Int16Array.from(m), o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c) };
}

/* ---------------- the setup ---------------- */

export interface SbSetup {
  armedIdx: number; // index (in tf bars) of the bar whose close armed the setup
  armedMinute: number;
  entry: number;
  stop: number;
  target: number;
  sweepLow: number;
}

/**
 * Looks for the setup using only bars [0, upto). Returns the first armed setup, or null.
 * Used identically by the backtest (whole day) and live trading (bars completed so far).
 */
export function findSetup(d: DayBars, tf: number, p: SbParams, upto = d.m.length): SbSetup | null {
  const n = Math.min(upto, d.m.length);
  const W = SB_WINDOW;
  let sessionLow = Infinity;
  let sweepIdx = -1; // bar with the lowest low since the sweep started
  for (let i = 0; i < n; i++) {
    if (d.m[i] >= W.end) break;
    if (sweepIdx < 0) {
      // 1. sweep: a bar starting in the window takes out the session low so far
      if (d.m[i] >= W.start && d.l[i] < sessionLow && sessionLow < Infinity) sweepIdx = i;
      sessionLow = Math.min(sessionLow, d.l[i]);
      continue;
    }
    if (d.l[i] < d.l[sweepIdx]) {
      sweepIdx = i; // still running lower: the sweep low moves down
      continue;
    }
    // 2. displacement + market structure shift
    let swingHigh = -Infinity;
    for (let k = Math.max(0, sweepIdx - 5); k < sweepIdx; k++) swingHigh = Math.max(swingHigh, d.h[k]);
    let avgRange = 0;
    const from = Math.max(0, i - 20);
    for (let k = from; k < i; k++) avgRange += d.h[k] - d.l[k];
    avgRange /= Math.max(1, i - from);
    const body = d.c[i] - d.o[i];
    if (!(d.c[i] > swingHigh && body > 0 && body >= avgRange)) continue;
    // 3. fair value gap inside the up-leg (sweep low .. this bar), needs bar d+1 to exist
    for (let k = sweepIdx + 1; k <= i; k++) {
      const after = k + 1;
      if (after >= n) break;
      const top = d.l[after];
      const bottom = d.h[k - 1];
      if (!(top > bottom)) continue;
      const armedIdx = Math.max(i, after);
      if (d.m[armedIdx] + tf > W.end) return null; // too late: the window closes before it could fill
      const stop = Math.round((d.l[sweepIdx] - 0.01) * 100) / 100;
      const entry = Math.round(top * 100) / 100;
      let target = -Infinity;
      for (let q = 0; q < sweepIdx; q++) target = Math.max(target, d.h[q]);
      target = Math.round(target * 100) / 100;
      if (!(entry > stop) || !(target - entry >= p.minRR * (entry - stop))) return null; // not enough room: no trade today
      // The leg after arming must not already have reached the target (handled by the fill logic).
      return { armedIdx, armedMinute: d.m[armedIdx] + tf, entry, stop, target, sweepLow: d.l[sweepIdx] };
    }
    // displacement without a gap: keep watching
  }
  return null;
}

export type SbExit = 'target' | 'stop' | 'close';
export interface SbTrade {
  symbol: string;
  date: string;
  entryMinute: number;
  exitMinute: number;
  entry: number;
  exit: number;
  stop: number;
  target: number;
  qty: number;
  ret: number; // after costs, fraction of position
  pnl: number;
  reason: SbExit;
}

/** Fill and manage a setup on 1-minute bars after it armed. Returns null if it never filled. */
export function playSetup(d1: DayBars, s: SbSetup): { entryMinute: number; entry: number; exitMinute: number; exit: number; reason: SbExit } | null {
  let i = 0;
  while (i < d1.m.length && d1.m[i] < s.armedMinute) i++;
  let filled = false;
  let entry = 0;
  let entryMinute = 0;
  for (; i < d1.m.length; i++) {
    if (!filled) {
      if (d1.m[i] >= SB_WINDOW.end) return null; // cancelled at 11:00
      if (d1.h[i] >= s.target && d1.l[i] > s.entry) return null; // ran to the target without us
      if (d1.l[i] <= s.entry) {
        filled = true;
        entry = Math.min(d1.o[i], s.entry);
        entryMinute = d1.m[i];
        // same bar: stop first (conservative)
        if (d1.l[i] <= s.stop) return { entryMinute, entry, exitMinute: d1.m[i], exit: Math.min(s.stop, d1.o[i]), reason: 'stop' };
        continue; // a target touch in the fill bar is not counted (order of moves unknown)
      }
      continue;
    }
    if (d1.m[i] >= SB_WINDOW.flatten) return { entryMinute, entry, exitMinute: d1.m[i], exit: d1.o[i], reason: 'close' };
    if (d1.l[i] <= s.stop) return { entryMinute, entry, exitMinute: d1.m[i], exit: Math.min(s.stop, d1.o[i]), reason: 'stop' };
    if (d1.h[i] >= s.target) return { entryMinute, entry, exitMinute: d1.m[i], exit: Math.max(s.target, d1.o[i]), reason: 'target' };
  }
  if (!filled) return null;
  const last = d1.m.length - 1;
  return { entryMinute, entry, exitMinute: d1.m[last], exit: d1.c[last], reason: 'close' };
}

/* ---------------- backtest with your risk limits ---------------- */

export interface SbSimOptions {
  limits: RiskLimits;
  costs: Costs;
  startingEquity: number;
  haltResetDays: number;
  tradeFrom?: string;
  tradeTo?: string;
}

/**
 * Day by day across both symbols, sized with the same rules as the risk engine
 * (risk per trade, max position, total exposure, cash, entries/day, daily loss, drawdown halt).
 */
export function simulateSilverBullet(daysBySymbol: Record<string, DayBars[]>, p: SbParams, o: SbSimOptions) {
  const L = o.limits;
  const byDate = new Map<string, { sym: string; d: DayBars }[]>();
  for (const [sym, days] of Object.entries(daysBySymbol)) {
    for (const d of days) {
      if (o.tradeFrom && d.date < o.tradeFrom) continue;
      if (o.tradeTo && d.date > o.tradeTo) continue;
      byDate.set(d.date, [...(byDate.get(d.date) ?? []), { sym, d }]);
    }
  }
  const dates = [...byDate.keys()].sort();
  let equity = o.startingEquity;
  let peak = equity;
  let maxDD = 0;
  let haltUntil = -1;
  const halts: { date: string; drawdownPct: number }[] = [];
  const trades: SbTrade[] = [];
  const equityCurve: { t: string; equity: number }[] = [];
  const skipped: Record<string, number> = {};
  const skip = (r: string) => (skipped[r] = (skipped[r] ?? 0) + 1);
  let signals = 0;
  let dailyLossBlocks = 0;
  let exposureMinutes = 0;
  for (const [di, date] of dates.entries()) {
    const startEq = equity;
    const halted = di < haltUntil;
    // Find both symbols' setups, then take them in the order they fill.
    const cands: { sym: string; s: SbSetup; play: NonNullable<ReturnType<typeof playSetup>> }[] = [];
    for (const { sym, d } of byDate.get(date)!) {
      const s = findSetup(aggregate(d, p.timeframe), p.timeframe, p);
      if (!s) continue;
      signals++;
      const play = playSetup(d, s);
      if (!play) {
        skip('limit not filled by 11:00');
        continue;
      }
      cands.push({ sym, s, play });
    }
    cands.sort((a, b) => a.play.entryMinute - b.play.entryMinute);
    let entries = 0;
    const open: { notional: number; exitMinute: number }[] = [];
    let realizedToday = 0;
    for (const c of cands) {
      if (halted) { skip('drawdown halt'); continue; }
      if (entries >= L.maxOrdersPerDay) { skip('max entries per day'); continue; }
      const lossPct = (-realizedToday / startEq) * 100;
      if (lossPct >= L.maxDailyLossPct) { dailyLossBlocks++; skip('daily loss limit'); continue; }
      if (c.play.entry < L.minPrice) { skip('price below minimum'); continue; }
      const live = open.filter((x) => x.exitMinute > c.play.entryMinute);
      if (live.length >= L.maxOpenPositions) { skip('max open positions'); continue; }
      const exposure = live.reduce((a, x) => a + x.notional, 0);
      const riskPerShare = c.play.entry - c.s.stop;
      const qty = Math.floor(Math.min(
        ((L.maxRiskPerTradePct / 100) * equity) / riskPerShare,
        ((L.maxPositionPct / 100) * equity) / c.play.entry,
        Math.max(0, (L.maxExposurePct / 100) * equity - exposure) / c.play.entry,
        Math.max(0, equity - exposure) / c.play.entry,
      ));
      if (qty < 1) { skip('position size below 1 share'); continue; }
      const slip = o.costs.slippageBps / 10_000;
      const buy = c.play.entry * (1 + slip);
      const sell = c.play.exit * (1 - slip);
      const fees = 2 * o.costs.commissionPerShare * qty + o.costs.secFeeRate * sell * qty;
      const pnl = (sell - buy) * qty - fees;
      const notional = buy * qty;
      equity += pnl;
      realizedToday += pnl;
      entries++;
      open.push({ notional, exitMinute: c.play.exitMinute });
      exposureMinutes += (notional / Math.max(1, equity)) * (c.play.exitMinute - c.play.entryMinute);
      trades.push({ symbol: c.sym, date, entryMinute: c.play.entryMinute, exitMinute: c.play.exitMinute, entry: buy, exit: sell, stop: c.s.stop, target: c.s.target, qty, ret: pnl / notional, pnl, reason: c.play.reason });
    }
    peak = Math.max(peak, equity);
    const dd = ((peak - equity) / peak) * 100;
    maxDD = Math.max(maxDD, dd);
    if (!halted && dd >= L.maxDrawdownPct) {
      halts.push({ date, drawdownPct: dd });
      haltUntil = di + 1 + o.haltResetDays;
      peak = equity; // simulated review and reset, like the app's manual reset
    }
    equityCurve.push({ t: date, equity });
  }
  const rets = trades.map((t) => t.ret);
  const n = rets.length;
  const mean = n ? rets.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const gp = trades.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
  const gl = -trades.filter((t) => t.pnl < 0).reduce((a, t) => a + t.pnl, 0);
  const years = dates.length / 252;
  const stats: SimStats = {
    trades: n,
    expectancyPct: mean * 100,
    profitFactor: gl > 0 ? gp / gl : gp > 0 ? 99 : 0,
    winRate: n ? (trades.filter((t) => t.pnl > 0).length / n) * 100 : 0,
    tStat: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0,
    totalReturnPct: ((equity - o.startingEquity) / o.startingEquity) * 100,
    cagrPct: years > 0 ? ((equity / o.startingEquity) ** (1 / years) - 1) * 100 : 0,
    maxDrawdownPct: maxDD,
    avgExposurePct: dates.length ? (exposureMinutes / (dates.length * 390)) * 100 : 0,
    years,
    drawdownHalts: halts.length,
    dailyLossBlocks,
    signals,
    skipped,
    delistedExits: 0,
  };
  return { stats, trades, equityCurve, halts, start: dates[0] ?? null, end: dates.at(-1) ?? null };
}

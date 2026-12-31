import type { Bar } from '../broker/types.js';
import { atrSeries, rsiSeries, smaSeries } from './indicators.js';
import { BACKTEST_BASKET, PAIR_SYMBOLS } from '../agents/universe.js';
import type { AltSeries } from '../data/altdata.js';

export interface ParamSpec {
  min: number;
  max: number;
  int: boolean;
  description: string;
}

export interface StrategyTemplate {
  id: string;
  name: string;
  description: string;
  params: Record<string, ParamSpec>;
  /** Returns entry signal per bar (evaluated at the bar's close; entry next open). */
  signals(bars: Bar[], p: Record<string, number>, peer?: Bar[], alt?: AltSeries): boolean[];
  /** Optional strategy exit signal per bar (evaluated at the close; exit next open). */
  exitSignals?(bars: Bar[], p: Record<string, number>, peer?: Bar[], alt?: AltSeries): boolean[];
  /** Needs research data (insider purchases etc.). */
  needsAlt?: boolean;
  /** Trades on minute bars through its own loop (silverBullet.ts); daily signals are always off. */
  intraday?: boolean;
  /** If set, the strategy can only trade (and is only backtested on) these symbols. */
  universe?: string[];
  /** Pair strategies need the partner stock's bars. */
  needsPeer?: boolean;
}

/**
 * Pairs statistics: z-score of log(price / partner price) vs its own rolling mean, and the
 * rolling correlation of daily returns. Uses only data up to each bar (no look-ahead).
 * Bars without a same-date partner bar get null.
 */
export function pairSeries(bars: Bar[], peer: Bar[], lookback: number) {
  const pc = new Map(peer.map((b) => [b.t.slice(0, 10), b.c]));
  const ratio: (number | null)[] = bars.map((b) => {
    const q = pc.get(b.t.slice(0, 10));
    return q && q > 0 && b.c > 0 ? Math.log(b.c / q) : null;
  });
  const z: (number | null)[] = new Array(bars.length).fill(null);
  const corr: (number | null)[] = new Array(bars.length).fill(null);
  for (let i = lookback; i < bars.length; i++) {
    const w = ratio.slice(i - lookback + 1, i + 1);
    if (w.some((x) => x === null)) continue;
    const xs = w as number[];
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
    if (sd > 0) z[i] = (xs[xs.length - 1] - m) / sd;
    // correlation of daily returns over the window
    const ra: number[] = [];
    const rb: number[] = [];
    for (let k = i - lookback + 1; k <= i; k++) {
      const a0 = bars[k - 1]?.c, a1 = bars[k].c;
      const b0 = pc.get(bars[k - 1]?.t.slice(0, 10) ?? ''), b1 = pc.get(bars[k].t.slice(0, 10));
      if (a0 && b0 && b1) {
        ra.push(a1 / a0 - 1);
        rb.push(b1 / b0 - 1);
      }
    }
    if (ra.length >= 10) {
      const ma = ra.reduce((a, b) => a + b, 0) / ra.length, mb = rb.reduce((a, b) => a + b, 0) / rb.length;
      let num = 0, da = 0, db = 0;
      for (let k = 0; k < ra.length; k++) {
        num += (ra[k] - ma) * (rb[k] - mb);
        da += (ra[k] - ma) ** 2;
        db += (rb[k] - mb) ** 2;
      }
      if (da > 0 && db > 0) corr[i] = num / Math.sqrt(da * db);
    }
  }
  return { z, corr };
}

const EXIT_PARAMS: Record<string, ParamSpec> = {
  stopAtr: { min: 1, max: 4, int: false, description: 'Protective stop distance in ATR(14) multiples' },
  targetAtr: { min: 1, max: 8, int: false, description: 'Take-profit distance in ATR(14) multiples' },
  maxHoldDays: { min: 2, max: 40, int: true, description: 'Exit after this many trading days' },
};

export const TEMPLATES: Record<string, StrategyTemplate> = {
  trend_pullback: {
    id: 'trend_pullback',
    name: 'Trend pullback',
    description: 'Buy short-term oversold dips (low RSI) while price is above a long-term moving average.',
    params: {
      trendSma: { min: 50, max: 250, int: true, description: 'Long-term trend SMA length' },
      rsiLen: { min: 2, max: 14, int: true, description: 'RSI length' },
      rsiEntry: { min: 5, max: 45, int: false, description: 'Enter when RSI is below this' },
      ...EXIT_PARAMS,
    },
    signals(bars, p) {
      const c = bars.map((b) => b.c);
      const t = smaSeries(c, p.trendSma);
      const r = rsiSeries(c, p.rsiLen);
      return c.map((x, i) => t[i] !== null && r[i] !== null && x > (t[i] as number) && (r[i] as number) < p.rsiEntry);
    },
  },
  breakout: {
    id: 'breakout',
    name: 'Volume breakout',
    description: 'Buy closes above the N-day high on above-average volume, in a long-term uptrend.',
    params: {
      lookback: { min: 20, max: 120, int: true, description: 'Breakout lookback (days)' },
      volMult: { min: 1, max: 3, int: false, description: 'Volume must exceed this multiple of 20-day average' },
      trendSma: { min: 50, max: 250, int: true, description: 'Trend filter SMA length' },
      ...EXIT_PARAMS,
    },
    signals(bars, p) {
      const c = bars.map((b) => b.c);
      const t = smaSeries(c, p.trendSma);
      const v = smaSeries(bars.map((b) => b.v), 20);
      const out = new Array(bars.length).fill(false);
      for (let i = p.lookback; i < bars.length; i++) {
        let hh = -Infinity;
        for (let k = i - p.lookback; k < i; k++) hh = Math.max(hh, bars[k].h);
        out[i] = t[i] !== null && v[i - 1] !== null && c[i] > hh && c[i] > (t[i] as number) && bars[i].v > p.volMult * (v[i - 1] as number);
      }
      return out;
    },
  },
  ma_cross: {
    id: 'ma_cross',
    name: 'Moving-average crossover',
    description: 'Buy when a fast moving average crosses above a slow moving average.',
    params: {
      fast: { min: 5, max: 50, int: true, description: 'Fast SMA length' },
      slow: { min: 20, max: 200, int: true, description: 'Slow SMA length (must be > fast)' },
      ...EXIT_PARAMS,
    },
    signals(bars, p) {
      const c = bars.map((b) => b.c);
      const f = smaSeries(c, p.fast);
      const s = smaSeries(c, p.slow);
      return c.map((_, i) => i > 0 && f[i] !== null && s[i] !== null && f[i - 1] !== null && s[i - 1] !== null && (f[i] as number) > (s[i] as number) && (f[i - 1] as number) <= (s[i - 1] as number));
    },
  },
  momentum: {
    id: 'momentum',
    name: 'Momentum continuation',
    description: 'Buy strong N-day performers in an uptrend that are not yet overbought.',
    params: {
      rocLen: { min: 20, max: 126, int: true, description: 'Rate-of-change lookback' },
      rocMin: { min: 0.03, max: 0.5, int: false, description: 'Minimum N-day return (0.1 = 10%)' },
      trendSma: { min: 50, max: 250, int: true, description: 'Trend filter SMA length' },
      rsiMax: { min: 55, max: 85, int: false, description: 'Skip if RSI(14) above this' },
      ...EXIT_PARAMS,
    },
    signals(bars, p) {
      const c = bars.map((b) => b.c);
      const t = smaSeries(c, p.trendSma);
      const r = rsiSeries(c, 14);
      const out = new Array(bars.length).fill(false);
      for (let i = p.rocLen; i < bars.length; i++) {
        const rc = c[i] / c[i - p.rocLen] - 1;
        // Only fire on the first day the condition becomes true, to avoid re-entering every day.
        const prevRc = i - 1 >= p.rocLen ? c[i - 1] / c[i - 1 - p.rocLen] - 1 : -Infinity;
        out[i] = t[i] !== null && r[i] !== null && c[i] > (t[i] as number) && rc >= p.rocMin && prevRc < p.rocMin && (r[i] as number) <= p.rsiMax;
      }
      return out;
    },
  },
  rsi2: {
    id: 'rsi2',
    name: 'RSI(2) mean reversion',
    description:
      'Classic short-term mean reversion: in a long-term uptrend (close above the trend average), buy when the 2-day RSI is very low (a sharp 1–3 day sell-off); sell when the close gets back above a short moving average.',
    params: {
      trendSma: { min: 100, max: 250, int: true, description: 'Long-term trend SMA length' },
      rsiEntry: { min: 2, max: 20, int: false, description: 'Enter when RSI(2) is below this' },
      exitSma: { min: 3, max: 10, int: true, description: 'Exit when the close is above this short SMA' },
      ...EXIT_PARAMS,
    },
    signals(bars, p) {
      const c = bars.map((b) => b.c);
      const t = smaSeries(c, p.trendSma);
      const r = rsiSeries(c, 2);
      return c.map((x, i) => t[i] !== null && r[i] !== null && x > (t[i] as number) && (r[i] as number) < p.rsiEntry);
    },
    exitSignals(bars, p) {
      const c = bars.map((b) => b.c);
      const m = smaSeries(c, p.exitSma);
      return c.map((x, i) => m[i] !== null && x > (m[i] as number));
    },
  },
  silver_bullet: {
    id: 'silver_bullet',
    name: 'ICT Silver Bullet (intraday, QQQ/SPY)',
    description:
      'ICT 2022 Silver Bullet, long side: between 10 and 11am New York time, QQQ or SPY takes out the morning low (liquidity sweep), then a strong up move breaks the last short-term high and leaves a fair value gap. Limit buy at the gap, stop below the sweep low, target the morning high. Always closed by 3:55pm.',
    intraday: true,
    universe: ['QQQ', 'SPY'],
    params: {
      timeframe: { min: 1, max: 5, int: true, description: 'Chart minutes per bar (1 or 5)' },
      minRR: { min: 1, max: 5, int: false, description: 'Target must be at least this many times the risk away' },
    },
    signals(bars) {
      return new Array(bars.length).fill(false);
    },
  },
  ict_sweep_fvg: {
    id: 'ict_sweep_fvg',
    name: 'Liquidity sweep + fair value gap (ICT-style)',
    description:
      'ICT 2022-mentorship model, long side, daily bars: price runs below an old low (sweeps sell-side liquidity) and closes back above it; then a strong up candle (displacement) breaks the last short-term high (market structure shift) and leaves a fair value gap (a gap between the high two bars back and the next bar\'s low). Buy the first pullback into that gap while price is in the lower half (discount) of the range.',
    params: {
      swingLookback: { min: 10, max: 60, int: true, description: 'The swept low is the lowest low of this many prior days (sell-side liquidity)' },
      setupWindow: { min: 4, max: 20, int: true, description: 'The whole setup must happen within this many days of the sweep' },
      displacementAtr: { min: 0.5, max: 3, int: false, description: 'Displacement candle body at least this many ATR(14)' },
      ...EXIT_PARAMS,
    },
    signals(bars, p) {
      const n = bars.length;
      const out = new Array(n).fill(false);
      const atr = atrSeries(bars, 14);
      const L = p.swingLookback;
      const W = p.setupWindow;
      for (let i = L + 3; i < n; i++) {
        // Look for the most recent valid setup ending at bar i.
        for (let s = i - 3; s >= Math.max(L, i - W); s--) {
          let prevLow = Infinity;
          for (let k = s - L; k < s; k++) prevLow = Math.min(prevLow, bars[k].l);
          // 1. Sweep: trades below the old low, closes back above it.
          if (!(bars[s].l < prevLow && bars[s].c > prevLow)) continue;
          let shortHigh = -Infinity;
          for (let k = Math.max(0, s - 5); k < s; k++) shortHigh = Math.max(shortHigh, bars[k].h);
          // 2. Displacement + market structure shift + fair value gap (bars d-1, d, d+1).
          let found = false;
          for (let d = s + 1; d + 2 <= i && !found; d++) {
            const a = atr[d];
            const body = bars[d].c - bars[d].o;
            if (a === null || body < p.displacementAtr * a || bars[d].c <= shortHigh) continue;
            const fvgBottom = bars[d - 1].h;
            const fvgTop = bars[d + 1].l;
            if (!(fvgTop > fvgBottom)) continue;
            found = true;
            // 3. Entry: FIRST pullback into the gap (after it formed) that holds above its bottom.
            let touchedBefore = false;
            for (let k = d + 2; k < i; k++) if (bars[k].l <= fvgTop) touchedBefore = true;
            if (touchedBefore || bars[i].l > fvgTop || bars[i].c < fvgBottom) break;
            // 4. Discount: below the middle of the range from the sweep low to the highest high since.
            let rangeHigh = -Infinity;
            for (let k = s; k < i; k++) rangeHigh = Math.max(rangeHigh, bars[k].h);
            const eq = (rangeHigh + bars[s].l) / 2;
            if (bars[i].l <= eq) out[i] = true;
          }
          if (found) break;
        }
      }
      return out;
    },
  },
  insider_buy: {
    id: 'insider_buy',
    name: 'Insider buying',
    description:
      "Buy after the company's own executives or directors buy its stock on the open market with their own money (SEC Form 4, code P), counted from the day the filing became public. Several different insiders buying close together (a \"cluster\") is the strongest version.",
    needsAlt: true,
    params: {
      minInsiders: { min: 1, max: 5, int: true, description: 'Different insiders who must have bought' },
      windowDays: { min: 5, max: 60, int: true, description: '...within this many calendar days (by filing date)' },
      minValue: { min: 0, max: 5_000_000, int: true, description: 'Total dollars bought by insiders in the window, at least' },
      ...EXIT_PARAMS,
    },
    signals(bars, p, _peer, alt) {
      const out = new Array(bars.length).fill(false);
      if (!alt?.purchases.length) return out;
      const P = alt.purchases;
      let hi = 0;
      let prevDay = '';
      for (let i = 0; i < bars.length; i++) {
        const d = bars[i].t.slice(0, 10);
        const before = hi;
        while (hi < P.length && P[hi].filed <= d) hi++;
        // Fire only on a bar where a new filing became public (since the previous bar).
        const fresh = P.slice(before, hi).some((x) => x.filed > prevDay);
        prevDay = d;
        if (!fresh) continue;
        const from = new Date(Date.parse(d) - p.windowDays * 86_400_000).toISOString().slice(0, 10);
        const win = P.slice(0, hi).filter((x) => x.filed > from);
        const owners = new Set(win.map((x) => x.owner || `${x.filed}:${x.value}`));
        const dollars = win.reduce((a, x) => a + x.value, 0);
        out[i] = owners.size >= p.minInsiders && dollars >= p.minValue;
      }
      return out;
    },
  },
  pairs_reversion: {
    id: 'pairs_reversion',
    name: 'Pairs reversion (long-only)',
    description:
      'Statistical-arbitrage style, long side only: for fixed pairs of similar companies (e.g. KO/PEP, V/MA), buy the stock that has fallen unusually far behind its partner (price-ratio z-score), while the two still move together. Exit when the gap closes. It does NOT short the partner, so it is not market-neutral.',
    universe: PAIR_SYMBOLS,
    needsPeer: true,
    params: {
      lookback: { min: 20, max: 120, int: true, description: 'Days used to measure the normal price ratio' },
      zEntry: { min: 1.5, max: 3.5, int: false, description: 'Buy when the stock is this many standard deviations behind its partner' },
      zExit: { min: 0, max: 1, int: false, description: 'Exit when the gap has closed to within this many standard deviations' },
      minCorr: { min: 0.3, max: 0.9, int: false, description: 'Only trade if daily returns are still at least this correlated' },
      ...EXIT_PARAMS,
    },
    signals(bars, p, peer) {
      if (!peer?.length) return bars.map(() => false);
      const { z, corr } = pairSeries(bars, peer, p.lookback);
      // Fire on the day the gap first crosses the threshold, not every day it stays wide.
      return bars.map((_, i) => i > 0 && z[i] !== null && corr[i] !== null && (z[i] as number) <= -p.zEntry && (z[i - 1] === null || (z[i - 1] as number) > -p.zEntry) && (corr[i] as number) >= p.minCorr);
    },
    exitSignals(bars, p, peer) {
      if (!peer?.length) return bars.map(() => false);
      const { z } = pairSeries(bars, peer, p.lookback);
      return z.map((v) => v !== null && v >= -p.zExit);
    },
  },
};

/** Validate and clamp AI-proposed parameters into the allowed ranges. Unknown keys are dropped. */
/** Templates the daily backtester, AI lab and Backtesting page can use. */
export const dailyTemplates = () => Object.values(TEMPLATES).filter((t) => !t.intraday);

export function sanitizeParams(templateId: string, raw: Record<string, unknown>): { ok: true; params: Record<string, number>; notes: string[] } | { ok: false; error: string } {
  const t = TEMPLATES[templateId];
  if (!t) return { ok: false, error: `Unknown template ${templateId}` };
  const params: Record<string, number> = {};
  const notes: string[] = [];
  for (const [k, spec] of Object.entries(t.params)) {
    let v = Number(raw[k]);
    if (!Number.isFinite(v)) {
      v = spec.int ? Math.round((spec.min + spec.max) / 2) : (spec.min + spec.max) / 2;
      notes.push(`${k} missing; defaulted to ${v}`);
    }
    if (v < spec.min || v > spec.max) {
      const c = Math.min(spec.max, Math.max(spec.min, v));
      notes.push(`${k}=${v} out of range; clamped to ${c}`);
      v = c;
    }
    params[k] = spec.int ? Math.round(v) : Math.round(v * 1000) / 1000;
  }
  if (templateId === 'ma_cross' && params.fast >= params.slow) return { ok: false, error: 'fast SMA must be shorter than slow SMA' };
  return { ok: true, params, notes };
}

export function randomParams(templateId: string, rnd: () => number = Math.random): Record<string, number> {
  const t = TEMPLATES[templateId];
  const raw: Record<string, number> = {};
  for (const [k, s] of Object.entries(t.params)) raw[k] = s.min + rnd() * (s.max - s.min);
  if (templateId === 'ma_cross' && raw.fast >= raw.slow) [raw.fast, raw.slow] = [Math.min(raw.fast, raw.slow), Math.max(raw.fast, raw.slow) + 10];
  const s = sanitizeParams(templateId, raw);
  return s.ok ? s.params : raw;
}

/** Symbols a template is backtested on: its own universe, otherwise the fixed backtest basket. */
export function backtestSymbols(templateId: string): string[] {
  return TEMPLATES[templateId]?.universe ?? BACKTEST_BASKET;
}

/** Restrict downloaded lab data to the template's backtest symbols (if those are present). */
export function barsForTemplate<T>(templateId: string, bars: Record<string, T>): Record<string, T> {
  const want = new Set(backtestSymbols(templateId));
  const picked = Object.fromEntries(Object.entries(bars).filter(([s]) => want.has(s)));
  return Object.keys(picked).length ? picked : bars;
}

/** Ranking value when there are more signals than room: lower RSI(2) = more oversold = first. */
export function rsi2Series(bars: Bar[]): (number | null)[] {
  return rsiSeries(bars.map((b) => b.c), 2);
}

/** Whether the strategy's own exit rule fires on the most recent completed bar (null = no such rule / no data). */
export function latestExitSignal(templateId: string, params: Record<string, number>, bars: Bar[], peer?: Bar[]): boolean | null {
  const t = TEMPLATES[templateId];
  if (!t?.exitSignals || !bars.length) return null;
  if (t.needsPeer && (!peer?.length || peer.at(-1)!.t.slice(0, 10) !== bars.at(-1)!.t.slice(0, 10))) return null;
  return Boolean(t.exitSignals(bars, params, peer).at(-1));
}

/** Whether the strategy signals an entry on the most recent completed bar. */
export function latestSignal(templateId: string, params: Record<string, number>, bars: Bar[], peer?: Bar[], alt?: AltSeries): { signal: boolean; atr: number | null; close: number } {
  const t = TEMPLATES[templateId];
  if (t.needsPeer && (!peer?.length || peer.at(-1)!.t.slice(0, 10) !== bars.at(-1)!.t.slice(0, 10))) return { signal: false, atr: null, close: bars[bars.length - 1].c };
  const sig = t.signals(bars, params, peer, alt);
  const atr = atrSeries(bars, 14);
  const i = bars.length - 1;
  return { signal: Boolean(sig[i]), atr: atr[i], close: bars[i].c };
}

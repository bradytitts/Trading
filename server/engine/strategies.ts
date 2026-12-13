import type { Bar } from '../broker/types.js';
import { atrSeries, rsiSeries, smaSeries } from './indicators.js';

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
  signals(bars: Bar[], p: Record<string, number>): boolean[];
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
};

/** Validate and clamp AI-proposed parameters into the allowed ranges. Unknown keys are dropped. */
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

/** Whether the strategy signals an entry on the most recent completed bar. */
export function latestSignal(templateId: string, params: Record<string, number>, bars: Bar[]): { signal: boolean; atr: number | null; close: number } {
  const t = TEMPLATES[templateId];
  const sig = t.signals(bars, params);
  const atr = atrSeries(bars, 14);
  const i = bars.length - 1;
  return { signal: Boolean(sig[i]), atr: atr[i], close: bars[i].c };
}

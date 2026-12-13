import type { Bar } from '../broker/types.js';

export function sma(values: number[], n: number, i: number): number | null {
  if (i + 1 < n) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += values[k];
  return s / n;
}

export function smaSeries(values: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  let s = 0;
  for (let i = 0; i < values.length; i++) {
    s += values[i];
    if (i >= n) s -= values[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

/** Wilder RSI */
export function rsiSeries(closes: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  let gain = 0,
    loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  out[n] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

export function atrSeries(bars: Bar[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  if (bars.length <= n) return out;
  const tr = bars.map((b, i) => (i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))));
  let a = 0;
  for (let i = 1; i <= n; i++) a += tr[i];
  a /= n;
  out[n] = a;
  for (let i = n + 1; i < bars.length; i++) {
    a = (a * (n - 1) + tr[i]) / n;
    out[i] = a;
  }
  return out;
}

export function highest(values: number[], n: number, endExclusive: number): number | null {
  if (endExclusive < n) return null;
  let m = -Infinity;
  for (let k = endExclusive - n; k < endExclusive; k++) m = Math.max(m, values[k]);
  return m;
}

export function roc(values: number[], n: number, i: number): number | null {
  if (i < n || values[i - n] === 0) return null;
  return values[i] / values[i - n] - 1;
}

export function stdevReturns(closes: number[], n: number, i: number): number | null {
  if (i < n) return null;
  const rets: number[] = [];
  for (let k = i - n + 1; k <= i; k++) rets.push(Math.log(closes[k] / closes[k - 1]));
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v);
}

export interface Features {
  price: number;
  sma20: number | null;
  sma50: number | null;
  sma200: number | null;
  rsi14: number | null;
  atr14: number | null;
  atrPct: number | null;
  roc20: number | null;
  roc60: number | null;
  vol20: number | null; // daily return stdev
  avgDollarVolume20: number | null;
  volumeRatio: number | null; // last volume / 20d avg volume
  high52w: number | null;
  distFrom52wHighPct: number | null;
  lastBarDate: string;
}

export function computeFeatures(bars: Bar[]): Features | null {
  if (bars.length < 60) return null;
  const c = bars.map((b) => b.c);
  const i = bars.length - 1;
  const atr = atrSeries(bars, 14)[i];
  const rsi = rsiSeries(c, 14)[i];
  let dv = 0,
    vsum = 0;
  for (let k = i - 19; k <= i; k++) {
    dv += bars[k].c * bars[k].v;
    vsum += bars[k].v;
  }
  const h52 = highest(bars.map((b) => b.h), Math.min(252, bars.length - 1), bars.length);
  return {
    price: c[i],
    sma20: sma(c, 20, i),
    sma50: sma(c, 50, i),
    sma200: sma(c, 200, i),
    rsi14: rsi,
    atr14: atr,
    atrPct: atr ? atr / c[i] : null,
    roc20: roc(c, 20, i),
    roc60: roc(c, 60, i),
    vol20: stdevReturns(c, 20, i),
    avgDollarVolume20: dv / 20,
    volumeRatio: vsum > 0 ? bars[i].v / (vsum / 20) : null,
    high52w: h52,
    distFrom52wHighPct: h52 ? (c[i] / h52 - 1) * 100 : null,
    lastBarDate: bars[i].t,
  };
}

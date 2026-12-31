import { describe, expect, it } from 'vitest';
import type { Bar } from '../broker/types.js';
import { TEMPLATES, sanitizeParams } from '../engine/strategies.js';
import { ictCandidates, candidatesFor } from '../engine/search.js';

const day = (i: number) => new Date(Date.UTC(2017, 0, 2 + i)).toISOString();
const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: day(i), o, h, l, c, v: 1_000_000 });

/** 30 quiet days around 100, then: sweep, displacement with a gap, pullback into the gap. */
function setup(pullbackLow: number, pullbackClose: number): Bar[] {
  const b: Bar[] = [];
  for (let i = 0; i < 30; i++) b.push(bar(i, 100, 101, 99, 100));
  b.push(bar(30, 100, 100.5, 97, 99.5)); // sweep: below 99 (old lows), closes back above
  b.push(bar(31, 99.5, 100.4, 99.2, 100)); // d-1: high 100.4
  b.push(bar(32, 100, 104.5, 99.9, 104.2)); // displacement: body 4.2 > ATR, closes above short-term high 101
  b.push(bar(33, 104.2, 106, 102, 105.5)); // d+1: low 102 -> gap 100.4..102
  b.push(bar(34, 105.5, 106.5, 104, 104.5)); // no touch yet
  b.push(bar(35, 104.5, 104.8, pullbackLow, pullbackClose)); // pullback
  return b;
}
const p = { swingLookback: 20, setupWindow: 10, displacementAtr: 1, stopAtr: 2, targetAtr: 4, maxHoldDays: 20 };
const sig = (b: Bar[]) => TEMPLATES.ict_sweep_fvg.signals(b, p);

describe('ICT liquidity sweep + fair value gap', () => {
  it('fires on the first pullback into the gap, not before', () => {
    const s = sig(setup(101.5, 102.5));
    expect(s.map((x, i) => (x ? i : -1)).filter((i) => i >= 0)).toEqual([35]);
  });
  it('does not fire if price closes below the gap', () => {
    expect(sig(setup(99.8, 100)).some(Boolean)).toBe(false);
  });
  it('does not fire without a sweep of the old low', () => {
    const b = setup(101.5, 102.5);
    b[30] = bar(30, 100, 100.5, 99.5, 99.8); // stays above 99
    expect(sig(b).some(Boolean)).toBe(false);
  });
  it('does not fire without a fair value gap', () => {
    const b = setup(101.5, 102.5);
    b[33] = bar(33, 104.2, 106, 100, 105.5); // d+1 low overlaps d-1 high
    expect(sig(b).some(Boolean)).toBe(false);
  });
  it('signals never depend on later bars', () => {
    const full = setup(101.5, 102.5);
    for (let i = 0; i < 10; i++) full.push(bar(36 + i, 103, 104, 90, 91));
    expect(sig(full).slice(0, 36)).toEqual(sig(full.slice(0, 36)));
  });
  it('pre-registered candidates are valid and separate', () => {
    for (const c of ictCandidates()) expect(sanitizeParams(c.template, c.params).ok).toBe(true);
    expect(candidatesFor('ict')).toHaveLength(2);
  });
});

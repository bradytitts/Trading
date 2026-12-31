import { audit, getDb, newId, now, parseJson } from '../db.js';
import type { Bar } from '../broker/types.js';
import { post } from '../agents/bus.js';
import { completedBars } from '../agents/scout.js';
import { DELISTED, SEARCH_UNIVERSE } from '../agents/universe.js';
import { insertStrategy, setStrategyStatus } from '../agents/strategy.js';
import { getContext, type ModeContext } from './context.js';
import { getEngineSettings, getLimits } from './state.js';
import { sanitizeParams, TEMPLATES } from './strategies.js';
import { simulatePortfolio, type SimStats } from './portfolioSim.js';
import { simulateSilverBullet, toDays, SB_SYMBOLS, type DayBars, type SbParams } from './silverBullet.js';
import { altReadyForSearch, altSeriesForAll, type AltSeries, type Overlay } from '../data/altdata.js';

/**
 * Pre-registered strategy search (paper only).
 *
 *  1. A FIXED list of candidates (below) is tested on data through 2018 only, with the
 *     portfolio simulator and your current risk limits. Every test is logged.
 *  2. The bar is set BEFORE any result is seen, and gets stricter with the total number of
 *     strategies ever tested (all runs): the trade-level t-statistic must clear a
 *     Bonferroni threshold, so testing more ideas can't manufacture a "winner".
 *  3. At most 3 finalists (best expectancy per unit of drawdown, one per strategy family).
 *     Their settings are frozen, then each is tested ONCE on 2019 onward. No retuning.
 *  4. Finalists that hold up on 2019+ are paper traded with your risk limits.
 *  5. If nothing passes, that is the result. The bar is never lowered.
 */
export const SEARCH_RULES = {
  searchEnd: '2018-12-31',
  holdoutStart: '2019-01-01',
  minTrades: 100,
  minProfitFactor: 1.3, // strictly above, after costs
  familywiseAlpha: 0.05, // chance of a false finalist across ALL strategies ever tested
  maxFinalists: 3,
  oneFinalistPerFamily: true,
  haltResetDays: 5,
  // Decided in advance: a finalist is paper traded if, on 2019+, it is still profitable after costs.
  holdoutDeploy: { minTrades: 30, minProfitFactor: 1.0, minExpectancyPct: 0 },
  ranking: 'expectancy per trade ÷ max drawdown (win rate is not used)',
};

const RATIONALE: Record<string, string> = {
  rsi2: 'Short-term overreaction: sharp 1–3 day sell-offs in liquid stocks/ETFs that are in long-term uptrends tend to partly reverse as liquidity providers are paid to absorb forced selling.',
  trend_pullback: 'Same short-term reversal effect as RSI(2), measured with slower RSI lengths: buying temporary weakness inside an established uptrend.',
  breakout: 'Time-series momentum / under-reaction: new highs on heavy volume often reflect news that prices absorb gradually.',
  ma_cross: 'Trend following: information diffuses slowly, so established trends tend to persist for weeks to months.',
  momentum: 'Momentum effect (documented across markets for decades): recent strong performers tend to keep outperforming in the short to medium term.',
  pairs_reversion: 'Relative mispricing: two economically linked companies are exposed to the same drivers, so an unusual gap between them tends to close.',
  silver_bullet: 'Stop-runs during the most active trading hour: the 10–11am New York window follows the opening auction and economic releases, when large orders sweep the morning lows (triggering clustered stop-losses) before the real move. A fast reversal that leaves a price gap suggests those sellers were absorbed. (ICT Silver Bullet.)',
  ict_sweep_fvg: 'Stop-runs and forced liquidation: a drop below an obvious prior low triggers clustered stop-loss sell orders; when that selling is absorbed and price reverses with force, the move often continues as short-term traders who sold are squeezed back in. (Popularized by ICT as a sell-side liquidity sweep, market structure shift and fair value gap.)',
  insider_buy: 'Insiders know their own company best. Open-market purchases with their own money (unlike sales, which happen for many reasons) have historically been followed by above-average returns, strongest when several insiders buy together.',
  insider_quality: 'Insider buying, restricted to companies that are profitable with non-shrinking sales, so insiders are less likely to be buying a falling knife.',
  rsi2_quality: 'Short-term overreaction (RSI(2)) in companies that are profitable and growing: a sell-off in a healthy business is more likely to be noise than news.',
  rsi2_short: 'Short-term overreaction (RSI(2)), skipping stocks that short sellers are hitting unusually hard: heavy shorting suggests the drop may be informed, not forced selling.',
  combined_score: 'All of the above at once: RSI(2) oversold entries, filtered for quality and heavy shorting, and ranked by a fixed, equal-weight score (oversold + insider buying + quality + light shorting) when there are more signals than room.',
};

type Cand = { family: string; template: string; params: Record<string, number>; overlay?: Overlay };

function grid(template: string, axes: Record<string, number[]>, fixed: Record<string, number>): Cand[] {
  let out: Record<string, number>[] = [{ ...fixed }];
  for (const [k, vals] of Object.entries(axes)) out = out.flatMap((p) => vals.map((v) => ({ ...p, [k]: v })));
  return out.map((params) => ({ family: template, template, params }));
}

/**
 * The complete, fixed candidate list: six families, two versions each (the most standard
 * settings for each idea), chosen before any search was run. RSI(2) competes on equal terms.
 * Fewer candidates keeps the significance bar reachable without lowering any rule.
 */
export const CANDIDATE_SET = 'six-families-x2-v1';
export type SearchSet = 'core' | 'research' | 'ict' | 'silver';
export const SEARCH_SETS: Record<SearchSet, { id: string; label: string }> = {
  ict: { id: 'ict-2022-daily-v1', label: 'ICT liquidity sweep + fair value gap (2)' },
  silver: { id: 'silver-bullet-v1', label: 'ICT Silver Bullet, intraday QQQ/SPY (2)' },
  core: { id: CANDIDATE_SET, label: 'Price-based strategies (12)' },
  research: { id: 'research-data-v1', label: 'Insider buying, quality, short selling & combined score (6)' },
};

/**
 * Research-data set, fixed in advance. Uses insider purchases (SEC Form 4, by filing date),
 * yearly company financials (SEC 10-K, first-reported numbers by filing date) and FINRA
 * short-sale volume. Standard settings only; every test counts toward the same rising bar.
 */
export function researchCandidates(): Cand[] {
  const rsi2 = { trendSma: 200, rsiEntry: 10, exitSma: 5, stopAtr: 3, targetAtr: 8, maxHoldDays: 10 };
  const ins = { windowDays: 30, stopAtr: 3, targetAtr: 6, maxHoldDays: 40 };
  return [
    { family: 'insider_buy', template: 'insider_buy', params: { ...ins, minInsiders: 2, minValue: 100_000 } },
    { family: 'insider_buy', template: 'insider_buy', params: { ...ins, minInsiders: 1, minValue: 500_000 } },
    { family: 'insider_quality', template: 'insider_buy', params: { ...ins, minInsiders: 1, minValue: 100_000 }, overlay: { quality: true } },
    { family: 'rsi2_quality', template: 'rsi2', params: rsi2, overlay: { quality: true } },
    { family: 'rsi2_short', template: 'rsi2', params: rsi2, overlay: { shortFilter: true } },
    { family: 'combined_score', template: 'rsi2', params: rsi2, overlay: { quality: true, shortFilter: true, ranking: 'combined' } },
  ];
}
/**
 * ICT 2022-mentorship model, translated to the app's long-only daily bars, fixed in advance.
 * Exits: stop 2 ATR (about below the swept low), target 4 ATR (about the next buy-side
 * liquidity, 2R as ICT teaches), out after 20 days.
 */
export function ictCandidates(): Cand[] {
  const base = { setupWindow: 10, displacementAtr: 1, stopAtr: 2, targetAtr: 4, maxHoldDays: 20 };
  return [
    { family: 'ict_sweep_fvg', template: 'ict_sweep_fvg', params: { ...base, swingLookback: 20 } },
    { family: 'ict_sweep_fvg', template: 'ict_sweep_fvg', params: { ...base, swingLookback: 40 } },
  ];
}
/** ICT Silver Bullet on minute bars, fixed in advance: 1-minute and 5-minute chart versions, 2R minimum. */
export function silverCandidates(): Cand[] {
  return [
    { family: 'silver_bullet', template: 'silver_bullet', params: { timeframe: 1, minRR: 2 } },
    { family: 'silver_bullet', template: 'silver_bullet', params: { timeframe: 5, minRR: 2 } },
  ];
}
export const candidatesFor = (set: SearchSet) =>
  set === 'research' ? researchCandidates() : set === 'ict' ? ictCandidates() : set === 'silver' ? silverCandidates() : searchCandidates();

/** 1-minute history for QQQ and SPY from 2016, fetched a year at a time and kept compact. */
export async function loadIntradayData(ctx: ModeContext, progress: (s: string) => void) {
  const days: Record<string, DayBars[]> = {};
  const endAll = new Date(Date.now() - 20 * 60_000);
  for (let y = 2016; y <= endAll.getUTCFullYear(); y++) {
    for (let q = 0; q < 4; q++) {
      const start = new Date(Date.UTC(y, q * 3, 1));
      if (start > endAll) break;
      const end = new Date(Math.min(Date.UTC(y, q * 3 + 3, 1) - 1, endAll.getTime()));
      progress(`downloading 1-minute bars for QQQ and SPY: ${y} Q${q + 1}`);
      const raw = await ctx.data.getIntradayBars(SB_SYMBOLS, '1Min', start, end, 'sip');
      for (const [s, b] of Object.entries(raw)) (days[s] ??= []).push(...toDays(b));
      await yieldLoop();
    }
  }
  const all = Object.values(days).flat().map((d) => d.date).sort();
  return {
    days,
    universe: { requested: SB_SYMBOLS.length, withData: Object.keys(days).length, missing: SB_SYMBOLS.filter((s) => !days[s]?.length), delistedRequested: 0, delistedWithData: [], earliestData: all[0] ?? null, notes: [`${all.length} symbol-days of regular-hours 1-minute bars (SIP, all exchanges).`] },
  };
}

export function searchCandidates(): Cand[] {
  const c = (template: string, params: Record<string, number>): Cand => ({ family: template, template, params });
  return [
    c('rsi2', { trendSma: 200, rsiEntry: 10, exitSma: 5, stopAtr: 3, targetAtr: 8, maxHoldDays: 10 }),
    c('rsi2', { trendSma: 200, rsiEntry: 5, exitSma: 5, stopAtr: 3, targetAtr: 8, maxHoldDays: 10 }),
    c('trend_pullback', { trendSma: 200, rsiLen: 3, rsiEntry: 20, stopAtr: 3, targetAtr: 3, maxHoldDays: 10 }),
    c('trend_pullback', { trendSma: 200, rsiLen: 5, rsiEntry: 30, stopAtr: 3, targetAtr: 3, maxHoldDays: 10 }),
    c('breakout', { lookback: 20, volMult: 1.5, trendSma: 200, stopAtr: 3, targetAtr: 4, maxHoldDays: 20 }),
    c('breakout', { lookback: 55, volMult: 1.5, trendSma: 200, stopAtr: 3, targetAtr: 4, maxHoldDays: 20 }),
    c('ma_cross', { fast: 20, slow: 100, stopAtr: 3, targetAtr: 6, maxHoldDays: 40 }),
    c('ma_cross', { fast: 50, slow: 200, stopAtr: 3, targetAtr: 6, maxHoldDays: 40 }),
    c('momentum', { rocLen: 126, rocMin: 0.1, trendSma: 200, rsiMax: 75, stopAtr: 3, targetAtr: 5, maxHoldDays: 20 }),
    c('momentum', { rocLen: 63, rocMin: 0.1, trendSma: 200, rsiMax: 75, stopAtr: 3, targetAtr: 5, maxHoldDays: 20 }),
    c('pairs_reversion', { lookback: 20, zEntry: 2, zExit: 0.5, minCorr: 0.5, stopAtr: 3, targetAtr: 6, maxHoldDays: 15 }),
    c('pairs_reversion', { lookback: 60, zEntry: 2, zExit: 0.5, minCorr: 0.5, stopAtr: 3, targetAtr: 6, maxHoldDays: 15 }),
  ];
}

/** Inverse standard normal CDF (Acklam). */
export function invNorm(p: number): number {
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) return -invNorm(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Required t-statistic after `n` total strategies tested (one-sided Bonferroni). Rises with n. */
export function requiredTStat(n: number) {
  return invNorm(1 - SEARCH_RULES.familywiseAlpha / Math.max(1, n));
}

export function evaluateCandidate(s: SimStats, bar: { minTStat: number }, rationale: string) {
  const fails: string[] = [];
  if (!rationale) fails.push('no plausible reason');
  if (s.trades < SEARCH_RULES.minTrades) fails.push(`${s.trades} trades (need ${SEARCH_RULES.minTrades}+)`);
  if (!(s.profitFactor > SEARCH_RULES.minProfitFactor)) fails.push(`profit factor ${s.profitFactor.toFixed(2)} (need above ${SEARCH_RULES.minProfitFactor})`);
  if (!(s.expectancyPct > 0)) fails.push(`expectancy ${s.expectancyPct.toFixed(2)}% per trade (must be positive)`);
  if (!(s.tStat >= bar.minTStat)) fails.push(`t-statistic ${s.tStat.toFixed(2)} (need ${bar.minTStat.toFixed(2)}+ given the number of strategies tested)`);
  return { passed: fails.length === 0, fails, score: s.expectancyPct / Math.max(1, s.maxDrawdownPct) };
}

export function pickFinalists<T extends { family: string; passed: boolean; score: number }>(rows: T[]): T[] {
  const out: T[] = [];
  for (const r of [...rows].filter((x) => x.passed).sort((a, b) => b.score - a.score)) {
    if (out.length >= SEARCH_RULES.maxFinalists) break;
    if (SEARCH_RULES.oneFinalistPerFamily && out.some((o) => o.family === r.family)) continue;
    out.push(r);
  }
  return out;
}

export function holdoutPasses(s: SimStats) {
  const h = SEARCH_RULES.holdoutDeploy;
  return s.trades >= h.minTrades && s.profitFactor > h.minProfitFactor && s.expectancyPct > h.minExpectancyPct;
}

/* ---------------- data ---------------- */

export async function loadSearchData(ctx: ModeContext) {
  const start = new Date('2015-01-01T00:00:00Z');
  const delistedSet = new Map(DELISTED.map((d) => [d.symbol, d]));
  const active = SEARCH_UNIVERSE.filter((s) => !delistedSet.has(s));
  const bars: Record<string, Bar[]> = {};
  const notes: string[] = [];
  const raw = await ctx.data.getDailyBars(active, start);
  for (const [s, b] of Object.entries(raw)) bars[s] = completedBars(b);
  // Delisted tickers: ask for the company the ticker meant at the time (asof), by year.
  const byYear = new Map<number, string[]>();
  for (const d of DELISTED) byYear.set(d.lastYear, [...(byYear.get(d.lastYear) ?? []), d.symbol]);
  for (const [year, syms] of byYear) {
    let got: Record<string, Bar[]> = {};
    try {
      got = await ctx.data.getDailyBars(syms, start, new Date(`${year}-12-31T23:59:59Z`), { asof: `${year}-01-01` });
    } catch (e) {
      try {
        got = await ctx.data.getDailyBars(syms, start, new Date(`${year}-12-31T23:59:59Z`));
        notes.push(`Historical ticker lookup failed for ${syms.join(', ')}; fetched by current ticker instead (${(e as Error).message}).`);
      } catch (e2) {
        notes.push(`No data for delisted ${syms.join(', ')}: ${(e2 as Error).message}`);
      }
    }
    for (const [s, b] of Object.entries(got)) {
      const kept = b.filter((x) => x.t.slice(0, 4) <= String(year));
      if (kept.length) bars[s] = kept;
    }
  }
  const missing = SEARCH_UNIVERSE.filter((s) => !bars[s]?.length);
  const firstDates = Object.values(bars).map((b) => b[0].t.slice(0, 10)).sort();
  return {
    bars,
    universe: {
      requested: SEARCH_UNIVERSE.length,
      withData: Object.keys(bars).length,
      missing,
      delistedRequested: DELISTED.length,
      delistedWithData: DELISTED.filter((d) => bars[d.symbol]?.length).map((d) => d.symbol),
      earliestData: firstDates[0] ?? null,
      notes,
    },
  };
}

export function truncate(bars: Record<string, Bar[]>, lastDay: string) {
  const out: Record<string, Bar[]> = {};
  for (const [s, b] of Object.entries(bars)) {
    const kept = b.filter((x) => x.t.slice(0, 10) <= lastDay);
    if (kept.length) out[s] = kept;
  }
  return out;
}

/* ---------------- the run ---------------- */

let runningId: string | null = null;
export const searchRunning = () => runningId;

export function recoverSearchRuns() {
  getDb().prepare("UPDATE search_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'").run(now());
}

export function startSearch(set: SearchSet = 'core'): { ok: true; runId: string } | { ok: false; error: string } {
  const ctx = getContext('paper');
  if (!ctx) return { ok: false, error: 'Alpaca paper keys are not configured' };
  if (runningId) return { ok: false, error: 'A strategy search is already running' };
  if (set === 'research') {
    const r = altReadyForSearch();
    if (!r.ready) return { ok: false, error: `Research data isn't downloaded yet (${r.why}). Tap "Download research data" first.` };
  }
  const runId = newId('srch');
  runningId = runId;
  void runSearch(ctx, runId, set).finally(() => (runningId = null));
  return { ok: true, runId };
}

const yieldLoop = () => new Promise((r) => setImmediate(r));

export async function runSearch(ctx: ModeContext, runId: string, set: SearchSet = 'core') {
  const db = getDb();
  const mode = 'paper' as const;
  const limits = getLimits(mode);
  const eng = getEngineSettings(mode);
  const costs = { slippageBps: eng.slippageBps, commissionPerShare: eng.commissionPerShare, secFeeRate: 0.0000278 };
  const cands = candidatesFor(set);
  const prior = (db.prepare("SELECT COUNT(*) n FROM search_tests WHERE mode = 'paper'").get() as { n: number }).n;
  const cumulative = prior + cands.length;
  const bar = { cumulativeTested: cumulative, minTStat: requiredTStat(cumulative), minTrades: SEARCH_RULES.minTrades, minProfitFactor: SEARCH_RULES.minProfitFactor };
  const priorHoldouts = (db.prepare("SELECT COUNT(*) n FROM search_tests WHERE mode = 'paper' AND holdout IS NOT NULL").get() as { n: number }).n;
  db.prepare('INSERT INTO search_runs(id, mode, started_at, status, progress, rules, limits, bar, cumulative_tested) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(runId, mode, now(), 'running', 'downloading price history', JSON.stringify({ ...SEARCH_RULES, candidateSet: SEARCH_SETS[set].id, costs, startingEquity: eng.startingBalance }), JSON.stringify(limits), JSON.stringify(bar), cumulative);
  const progress = (p: string) => db.prepare('UPDATE search_runs SET progress = ? WHERE id = ?').run(p, runId);
  post(mode, null, 'backtest', 'observation', `Strategy search started: ${cands.length} pre-registered candidates, tested on data through ${SEARCH_RULES.searchEnd} with your risk limits. ${cumulative} strategies tested in total so far, so finalists need a t-statistic of ${bar.minTStat.toFixed(2)}+.`);
  try {
    const simOpts = { limits, costs, startingEquity: eng.startingBalance, haltResetDays: SEARCH_RULES.haltResetDays };
    let bars: Record<string, Bar[]> = {};
    let searchBars: Record<string, Bar[]> = {};
    let minuteDays: Record<string, DayBars[]> = {};
    if (set === 'silver') {
      const r = await loadIntradayData(ctx, progress);
      minuteDays = r.days;
      db.prepare('UPDATE search_runs SET universe = ? WHERE id = ?').run(JSON.stringify(r.universe), runId);
      if (!Object.values(minuteDays).some((d) => d.some((x) => x.date <= SEARCH_RULES.searchEnd))) throw new Error(`No minute data on or before ${SEARCH_RULES.searchEnd} was returned`);
    } else {
      const r = await loadSearchData(ctx);
      bars = r.bars;
      db.prepare('UPDATE search_runs SET universe = ? WHERE id = ?').run(JSON.stringify(r.universe), runId);
      searchBars = truncate(bars, SEARCH_RULES.searchEnd);
      if (!Object.keys(searchBars).length) throw new Error(`No price data on or before ${SEARCH_RULES.searchEnd} was returned`);
    }
    // Research data, aligned point-in-time to each period's bars (built separately so nothing after 2018 leaks in).
    let altSearch: Record<string, AltSeries> | undefined;
    let altAll: Record<string, AltSeries> | undefined;
    if (set === 'research') {
      progress('lining up insider, financial and short-selling data');
      await yieldLoop();
      altSearch = altSeriesForAll(searchBars);
      altAll = altSeriesForAll(bars);
    }

    // ---- Phase 1: test every candidate on data through 2018. Log all of them. ----
    const insert = db.prepare('INSERT INTO search_tests(run_id, mode, seq, family, template, params, rationale, stats, passed, fail_reasons, score, created_at, overlay) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const rows: { id: number; family: string; template: string; params: Record<string, number>; overlay: Overlay | null; passed: boolean; score: number; stats: SimStats }[] = [];
    for (let n = 0; n < cands.length; n++) {
      const c = cands[n];
      progress(`testing ${n + 1} of ${cands.length} on data through ${SEARCH_RULES.searchEnd}`);
      await yieldLoop();
      const sp = sanitizeParams(c.template, c.params);
      const params = sp.ok ? sp.params : c.params;
      const rationale = RATIONALE[c.family] ?? '';
      const r = set === 'silver'
        ? simulateSilverBullet(minuteDays, params as unknown as SbParams, { ...simOpts, tradeTo: SEARCH_RULES.searchEnd })
        : simulatePortfolio(c.template, params, searchBars, { ...simOpts, alt: altSearch, overlay: c.overlay ?? null });
      const v = evaluateCandidate(r.stats, bar, rationale);
      const res = insert.run(runId, mode, n + 1, c.family, c.template, JSON.stringify(params), rationale, JSON.stringify({ ...r.stats, start: r.start, end: r.end, halts: r.halts }), v.passed ? 1 : 0, JSON.stringify(v.fails), v.score, now(), c.overlay ? JSON.stringify(c.overlay) : null);
      rows.push({ id: Number(res.lastInsertRowid), family: c.family, template: c.template, params, overlay: c.overlay ?? null, passed: v.passed, score: v.score, stats: r.stats });
      db.prepare('UPDATE search_runs SET tested = ? WHERE id = ?').run(n + 1, runId);
    }
    const passedCount = rows.filter((r) => r.passed).length;
    const finalists = pickFinalists(rows);
    if (!finalists.length) {
      const outcome = { passed: 0, finalists: [], deployed: [], message: `None of the ${cands.length} strategies passed the bar. The bar was not lowered and nothing will be paper traded.` };
      db.prepare('UPDATE search_runs SET status = ?, finished_at = ?, progress = ?, outcome = ? WHERE id = ?').run('completed', now(), 'done', JSON.stringify(outcome), runId);
      post(mode, null, 'critic', 'rejection', `Strategy search finished: ${cands.length} tested (${cumulative} in total), none passed. Nothing deployed; the bar stays where it is.`);
      audit(mode, 'strategy-search', 'search_completed', { runId, tested: cands.length, passed: 0 });
      return;
    }
    // Freeze finalists BEFORE looking at 2019+.
    for (const f of finalists) db.prepare('UPDATE search_tests SET finalist = 1 WHERE id = ?').run(f.id);
    audit(mode, 'strategy-search', 'finalists_frozen', { runId, finalists: finalists.map((f) => ({ id: f.id, template: f.template, params: f.params })) });

    // ---- Phase 2: one test each on 2019 onward. Written once, never re-run. ----
    const deployed: { testId: number; strategyId: string; name: string }[] = [];
    for (const [n, f] of finalists.entries()) {
      progress(`one-time test of finalist ${n + 1} of ${finalists.length} on ${SEARCH_RULES.holdoutStart} onward`);
      await yieldLoop();
      const h = set === 'silver'
        ? simulateSilverBullet(minuteDays, f.params as unknown as SbParams, { ...simOpts, tradeFrom: SEARCH_RULES.holdoutStart })
        : simulatePortfolio(f.template, f.params, bars, { ...simOpts, tradeFrom: SEARCH_RULES.holdoutStart, alt: altAll, overlay: f.overlay });
      const pass = holdoutPasses(h.stats);
      const wrote = db.prepare('UPDATE search_tests SET holdout = ?, holdout_at = ? WHERE id = ? AND holdout IS NULL')
        .run(JSON.stringify({ ...h.stats, start: h.start, end: h.end, halts: h.halts, passed: pass, equityCurve: h.equityCurve.filter((_, i, a) => i % 5 === 0 || i === a.length - 1) }), now(), f.id);
      if (!wrote.changes) continue; // already tested once: never overwrite
      if (pass) {
        const tpl = TEMPLATES[f.template];
        const row = insertStrategy(mode, {
          template: f.template,
          params: f.params,
          name: `${tpl.name} (search ${runId.slice(-4)})`,
          rationale: `${RATIONALE[f.family]} | Pre-registered search ${runId}: through 2018 ${f.stats.trades} trades, PF ${f.stats.profitFactor.toFixed(2)}, expectancy ${f.stats.expectancyPct.toFixed(2)}%, max DD ${f.stats.maxDrawdownPct.toFixed(1)}%; 2019+ (one test) ${h.stats.trades} trades, PF ${h.stats.profitFactor.toFixed(2)}, expectancy ${h.stats.expectancyPct.toFixed(2)}%, max DD ${h.stats.maxDrawdownPct.toFixed(1)}%.`,
          createdBy: 'strategy-search',
          aiUsed: false,
          overlay: f.overlay,
        });
        setStrategyStatus(mode, row.id, 'deployed', `Finalist of strategy search ${runId}; held up on 2019+ in its single test. Paper trading with your current risk limits.`);
        db.prepare('UPDATE search_tests SET strategy_id = ? WHERE id = ?').run(row.id, f.id);
        deployed.push({ testId: f.id, strategyId: row.id, name: row.name });
        audit(mode, 'strategy-search', 'strategy_deployed', { runId, testId: f.id, strategyId: row.id });
      }
    }
    const outcome = {
      passed: passedCount,
      finalists: finalists.map((f) => f.id),
      deployed,
      holdoutPreviouslyUsed: priorHoldouts,
      message: deployed.length
        ? `${deployed.length} of ${finalists.length} finalist(s) held up on 2019+ and are now paper trading.`
        : `${finalists.length} finalist(s) passed through 2018 but none held up on 2019+. Nothing deployed; no retuning.`,
    };
    db.prepare('UPDATE search_runs SET status = ?, finished_at = ?, progress = ?, outcome = ? WHERE id = ?').run('completed', now(), 'done', JSON.stringify(outcome), runId);
    post(mode, null, 'critic', deployed.length ? 'approval' : 'rejection', `Strategy search finished: ${cands.length} tested (${cumulative} in total), ${passedCount} passed, ${finalists.length} finalist(s). ${outcome.message}`);
    audit(mode, 'strategy-search', 'search_completed', { runId, tested: cands.length, passed: passedCount, deployed: deployed.length });
  } catch (e) {
    const msg = (e as Error).message;
    db.prepare('UPDATE search_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?').run('failed', now(), msg, runId);
    post(mode, null, 'system', 'error', `Strategy search failed: ${msg}`);
  }
}

export function searchSummary() {
  const db = getDb();
  const runs = (db.prepare("SELECT * FROM search_runs WHERE mode = 'paper' ORDER BY started_at DESC LIMIT 20").all() as Record<string, unknown>[]).map((r) => ({
    ...r,
    rules: parseJson(r.rules as string, null),
    limits: parseJson(r.limits as string, null),
    universe: parseJson(r.universe as string, null),
    bar: parseJson(r.bar as string, null),
    outcome: parseJson(r.outcome as string, null),
  }));
  const totalTested = (db.prepare("SELECT COUNT(*) n FROM search_tests WHERE mode = 'paper'").get() as { n: number }).n;
  const sets = (Object.keys(SEARCH_SETS) as SearchSet[]).map((k) => {
    const n = candidatesFor(k).length;
    return { key: k, ...SEARCH_SETS[k], candidates: n, nextBar: { cumulativeTested: totalTested + n, minTStat: requiredTStat(totalTested + n) } };
  });
  return { runs, totalTested, running: runningId, nextBar: sets[0].nextBar, candidates: sets[0].candidates, sets, rules: SEARCH_RULES };
}

export function searchTests(runId: string) {
  return (getDb().prepare("SELECT * FROM search_tests WHERE mode = 'paper' AND run_id = ? ORDER BY seq").all(runId) as Record<string, unknown>[]).map((t) => ({
    ...t,
    params: parseJson(t.params as string, {}),
    stats: parseJson(t.stats as string, null),
    fail_reasons: parseJson(t.fail_reasons as string, []),
    holdout: parseJson(t.holdout as string, null),
    overlay: parseJson(t.overlay as string, null),
    templateName: TEMPLATES[t.template as string]?.name ?? t.template,
  }));
}

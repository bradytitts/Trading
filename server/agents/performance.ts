import { getDb, getSetting, now, parseJson, setSetting } from '../db.js';
import { askJson, type AiBudget } from '../ai/openai.js';
import type { Mode } from '../config.js';
import { getEngineSettings } from '../engine/state.js';
import type { TradeRow } from '../engine/trades.js';
import { post } from './bus.js';
import { loadStrategies, setStrategyStatus } from './strategy.js';

export const RETIREMENT = {
  minTrades: 8,
  minProfitFactor: 0.8,
  maxStrategyLossPctOfStart: 2,
  recentWindow: 10,
};

export interface StrategyLiveStats {
  trades: number;
  wins: number;
  winRate: number;
  totalPl: number;
  profitFactor: number;
  expectancyPct: number;
  recentExpectancyPct: number | null;
  backtestExpectancyPct: number | null;
}

export function strategyLiveStats(mode: Mode, strategyId: string): StrategyLiveStats {
  const trades = getDb()
    .prepare("SELECT * FROM trades WHERE mode = ? AND strategy_id = ? AND status = 'closed' AND realized_pl IS NOT NULL ORDER BY exit_at")
    .all(mode, strategyId) as TradeRow[];
  const wins = trades.filter((t) => (t.realized_pl ?? 0) > 0);
  const gw = wins.reduce((a, t) => a + (t.realized_pl ?? 0), 0);
  const gl = -trades.filter((t) => (t.realized_pl ?? 0) <= 0).reduce((a, t) => a + (t.realized_pl ?? 0), 0);
  const rets = trades.map((t) => (t.realized_plpc ?? 0) * 100);
  const recent = rets.slice(-RETIREMENT.recentWindow);
  const s = getDb().prepare('SELECT b.out_sample FROM strategies s JOIN backtests b ON b.id = s.backtest_id WHERE s.id = ?').get(strategyId) as { out_sample: string } | undefined;
  return {
    trades: trades.length,
    wins: wins.length,
    winRate: trades.length ? wins.length / trades.length : 0,
    totalPl: trades.reduce((a, t) => a + (t.realized_pl ?? 0), 0),
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? 99 : 0,
    expectancyPct: rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0,
    recentExpectancyPct: recent.length >= 5 ? recent.reduce((a, b) => a + b, 0) / recent.length : null,
    backtestExpectancyPct: s ? parseJson<{ expectancyPct: number }>(s.out_sample, { expectancyPct: 0 }).expectancyPct : null,
  };
}

/** Performance Agent: detects deterioration and retires strategies using fixed, predefined criteria. */
export async function runPerformanceReview(mode: Mode, cycleId: string, budget: AiBudget, opts: { report: boolean }) {
  const eng = getEngineSettings(mode);
  const retired: string[] = [];
  for (const s of loadStrategies(mode, 'deployed')) {
    const st = strategyLiveStats(mode, s.id);
    const reasons: string[] = [];
    if (st.trades >= RETIREMENT.minTrades && st.profitFactor < RETIREMENT.minProfitFactor) reasons.push(`live profit factor ${st.profitFactor.toFixed(2)} < ${RETIREMENT.minProfitFactor} after ${st.trades} trades`);
    if (st.totalPl < -(RETIREMENT.maxStrategyLossPctOfStart / 100) * eng.startingBalance) reasons.push(`strategy lost $${(-st.totalPl).toFixed(2)} (> ${RETIREMENT.maxStrategyLossPctOfStart}% of starting balance)`);
    if (st.recentExpectancyPct !== null && st.recentExpectancyPct < 0 && st.backtestExpectancyPct !== null && st.recentExpectancyPct < st.backtestExpectancyPct - 1)
      reasons.push(`deteriorating: recent expectancy ${st.recentExpectancyPct.toFixed(2)}% vs backtest ${st.backtestExpectancyPct.toFixed(2)}%`);
    if (reasons.length) {
      setStrategyStatus(mode, s.id, 'retired', reasons.join('; '));
      retired.push(s.name);
      post(mode, cycleId, 'performance', 'decision', `Retired "${s.name}": ${reasons.join('; ')}. Open positions keep their stops and exits.`, { strategyId: s.id, stats: st });
    }
  }

  if (opts.report) {
    const lastReport = getSetting<string | null>(`${mode}.lastPerformanceReport`, null);
    if (!lastReport || Date.now() - Date.parse(lastReport) > 20 * 3600_000) {
      const metrics = accountMetrics(mode);
      const strategies = loadStrategies(mode, 'deployed').map((s) => ({ name: s.name, ...strategyLiveStats(mode, s.id) }));
      const ai = await askJson<{ report: string; concerns: string[] }>(
        'You are the Performance Agent. Write a short, honest performance report for a beginner investor based ONLY on the metrics given. Mention sample size limitations. Output {"report": string (<=120 words), "concerns": string[]}.',
        JSON.stringify({ mode, metrics, strategies }),
        budget,
      );
      const text = ai.ok && ai.data ? `${ai.data.report}${ai.data.concerns?.length ? ` Concerns: ${ai.data.concerns.join('; ')}` : ''}`
        : `Closed trades: ${metrics.closedTrades}, win rate ${(metrics.winRate * 100).toFixed(0)}%, realized P&L $${metrics.realizedPl.toFixed(2)}. (AI summary unavailable)`;
      post(mode, cycleId, 'performance', 'report', text, { metrics, strategies }, { aiUsed: ai.ok });
      setSetting(`${mode}.lastPerformanceReport`, now());
    }
  }
  return { retired };
}

export function accountMetrics(mode: Mode) {
  const db = getDb();
  const closed = db.prepare("SELECT * FROM trades WHERE mode = ? AND status = 'closed' AND realized_pl IS NOT NULL ORDER BY exit_at").all(mode) as TradeRow[];
  const wins = closed.filter((t) => (t.realized_pl ?? 0) > 0);
  const losses = closed.filter((t) => (t.realized_pl ?? 0) <= 0);
  const gw = wins.reduce((a, t) => a + (t.realized_pl ?? 0), 0);
  const gl = -losses.reduce((a, t) => a + (t.realized_pl ?? 0), 0);
  const snaps = db.prepare('SELECT ts, equity FROM equity_snapshots WHERE mode = ? ORDER BY ts').all(mode) as { ts: string; equity: number }[];
  // Daily closes from snapshots (last snapshot per day)
  const byDay = new Map<string, number>();
  for (const s of snaps) byDay.set(s.ts.slice(0, 10), s.equity);
  const daily = [...byDay.values()];
  const rets = daily.slice(1).map((v, i) => v / daily[i] - 1);
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const sd = rets.length > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1)) : 0;
  let peak = -Infinity,
    mdd = 0;
  for (const v of daily) {
    peak = Math.max(peak, v);
    mdd = Math.max(mdd, peak > 0 ? 1 - v / peak : 0);
  }
  return {
    closedTrades: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: closed.length ? wins.length / closed.length : 0,
    realizedPl: gw - gl,
    avgWin: wins.length ? gw / wins.length : 0,
    avgLoss: losses.length ? -gl / losses.length : 0,
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? null : 0,
    bestTrade: closed.length ? Math.max(...closed.map((t) => t.realized_pl ?? 0)) : null,
    worstTrade: closed.length ? Math.min(...closed.map((t) => t.realized_pl ?? 0)) : null,
    dailySharpe: sd > 0 && rets.length >= 10 ? (mean / sd) * Math.sqrt(252) : null,
    maxDrawdownPct: mdd * 100,
    trackedDays: daily.length,
  };
}

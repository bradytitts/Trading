import { getDb, newId, now } from '../db.js';
import type { Mode } from '../config.js';
import type { Bar } from '../broker/types.js';
import { evaluateStrategy, type BacktestResult, type Costs } from '../engine/backtester.js';
import { barsForTemplate, sanitizeParams, TEMPLATES } from '../engine/strategies.js';
import { altSeriesForAll } from '../data/altdata.js';
import { post } from './bus.js';
import type { StrategyRow } from './strategy.js';

/** Backtesting Agent: deterministic simulation; it does not use AI. */
export function backtestStrategy(mode: Mode, cycleId: string | null, s: StrategyRow, bars: Record<string, Bar[]>, costs: Costs): { id: string; result: BacktestResult } {
  const picked = barsForTemplate(s.template, bars);
  const alt = TEMPLATES[s.template]?.needsAlt ? altSeriesForAll(picked) : undefined;
  const result = evaluateStrategy(s.template, s.params, picked, costs, (raw) => {
    const r = sanitizeParams(s.template, raw);
    return r.ok ? r.params : null;
  }, alt);
  const id = newId('bt');
  getDb()
    .prepare(`INSERT INTO backtests(id, mode, strategy_id, created_at, symbols, period_start, period_end, split_date, costs, in_sample, out_sample, qualified, verdict, equity_curve, sample_trades)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, mode, s.id, now(), JSON.stringify(result.symbols), result.start, result.end, result.splitDate, JSON.stringify(costs),
      JSON.stringify(result.inSample), JSON.stringify(result.outSample), result.qualified ? 1 : 0,
      JSON.stringify({ reasons: result.reasons, overfitWarnings: result.overfitWarnings, robustness: result.robustness, caveats: CAVEATS }),
      JSON.stringify(result.equityCurve), JSON.stringify(result.sampleTrades));
  const o = result.outSample;
  post(mode, cycleId, 'backtest', result.qualified ? 'approval' : 'rejection',
    `"${s.name}": out-of-sample ${o.trades} trades, win ${(o.winRate * 100).toFixed(0)}%, PF ${o.profitFactor.toFixed(2)}, expectancy ${o.expectancyPct.toFixed(2)}%/trade, max DD ${o.maxDrawdownPct.toFixed(1)}% → ${result.qualified ? 'QUALIFIES' : 'does not qualify'}`,
    { backtestId: id, strategyId: s.id, reasons: result.reasons, overfit: result.overfitWarnings, inSample: result.inSample, outSample: o });
  return { id, result };
}

export const CAVEATS = [
  'Past performance does not guarantee future results.',
  'Backtest uses today\'s list of large companies (survivorship bias) and daily bars only.',
  'Fills assume next-day open plus slippage; real fills may differ, especially around gaps and earnings.',
];

import type { Mode } from '../config.js';
import { getDb, now } from '../db.js';

export type AgentName = 'scout' | 'research' | 'strategy' | 'backtest' | 'critic' | 'portfolio' | 'risk' | 'execution' | 'performance' | 'system';

export const AGENTS: { id: AgentName; name: string; role: string }[] = [
  { id: 'scout', name: 'Scout', role: 'Scans the eligible stock universe and ranks opportunities' },
  { id: 'research', name: 'Research', role: 'Studies price action, volume, trend and news for candidates' },
  { id: 'strategy', name: 'Strategy', role: 'Develops trading hypotheses with entry/exit rules' },
  { id: 'backtest', name: 'Backtesting', role: 'Tests strategies on history with costs, slippage and out-of-sample data' },
  { id: 'critic', name: 'Critic', role: 'Challenges proposals, detects overfitting, rejects weak trades' },
  { id: 'portfolio', name: 'Portfolio Manager', role: 'Sizes positions, manages allocation, exposure and exits' },
  { id: 'risk', name: 'Risk Manager', role: 'Deterministic gate: checks every order against hard limits' },
  { id: 'execution', name: 'Execution', role: 'Places, verifies and reconciles orders with the broker' },
  { id: 'performance', name: 'Performance', role: 'Measures results, detects deterioration, retires strategies' },
];

export type MessageKind = 'observation' | 'proposal' | 'decision' | 'approval' | 'rejection' | 'action' | 'report' | 'warning' | 'error';

/** Shared communication channel. Every agent writes here; later agents read earlier records. */
export function post(
  mode: Mode,
  cycleId: string | null,
  agent: AgentName,
  kind: MessageKind,
  summary: string,
  payload?: unknown,
  opts: { symbol?: string; aiUsed?: boolean } = {},
): number {
  const r = getDb()
    .prepare('INSERT INTO agent_messages(mode, cycle_id, ts, agent, kind, symbol, summary, payload, ai_used) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(mode, cycleId, now(), agent, kind, opts.symbol ?? null, summary.slice(0, 1000), payload === undefined ? null : JSON.stringify(payload), opts.aiUsed ? 1 : 0);
  return Number(r.lastInsertRowid);
}

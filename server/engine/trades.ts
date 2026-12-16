import { getDb, newId, now } from '../db.js';
import type { Mode } from '../config.js';

export interface TradeRow {
  id: string;
  mode: Mode;
  symbol: string;
  side: string;
  strategy_id: string | null;
  status: 'pending' | 'open' | 'closing' | 'closed' | 'cancelled';
  qty: number;
  planned_entry: number | null;
  entry_price: number | null;
  entry_at: string | null;
  exit_price: number | null;
  exit_at: string | null;
  exit_reason: string | null;
  stop_price: number | null;
  target_price: number | null;
  initial_stop: number | null;
  max_hold_days: number | null;
  high_water: number | null;
  realized_pl: number | null;
  realized_plpc: number | null;
  reasoning: string | null;
  research_id: number | null;
  cycle_id: string | null;
  created_at: string;
  updated_at: string;
}

export function createTrade(t: { mode: Mode; symbol: string; strategyId: string | null; qty: number; plannedEntry: number; stop: number; target: number; maxHoldDays: number | null; reasoning: string; researchId: number | null; cycleId: string | null }): string {
  const id = newId('trade');
  const ts = now();
  getDb()
    .prepare(`INSERT INTO trades(id, mode, symbol, strategy_id, status, qty, planned_entry, stop_price, target_price, initial_stop, max_hold_days, reasoning, research_id, cycle_id, created_at, updated_at)
      VALUES (?,?,?,?, 'pending', ?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, t.mode, t.symbol, t.strategyId, t.qty, t.plannedEntry, t.stop, t.target, t.stop, t.maxHoldDays, t.reasoning, t.researchId, t.cycleId, ts, ts);
  return id;
}

export function getTrade(mode: Mode, id: string): TradeRow | undefined {
  return getDb().prepare('SELECT * FROM trades WHERE mode = ? AND id = ?').get(mode, id) as TradeRow | undefined;
}

export function tradesByStatus(mode: Mode, statuses: TradeRow['status'][]): TradeRow[] {
  return getDb().prepare(`SELECT * FROM trades WHERE mode = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at`).all(mode, ...statuses) as TradeRow[];
}

export function updateTrade(mode: Mode, id: string, patch: Partial<TradeRow>) {
  const keys = Object.keys(patch).filter((k) => k !== 'id' && k !== 'mode');
  if (!keys.length) return;
  getDb()
    .prepare(`UPDATE trades SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE mode = ? AND id = ?`)
    .run(...keys.map((k) => (patch as Record<string, unknown>)[k]), now(), mode, id);
}

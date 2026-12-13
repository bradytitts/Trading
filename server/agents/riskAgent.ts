import { getDb, now } from '../db.js';
import type { Mode } from '../config.js';
import type { RiskDecision } from '../engine/riskEngine.js';
import { post } from './bus.js';

/** Risk Manager agent = thin logger around the deterministic risk engine. */
export function logRisk(mode: Mode, cycleId: string | null, symbol: string, d: RiskDecision, kind: 'entry' | 'exit') {
  getDb()
    .prepare('INSERT INTO risk_events(mode, ts, type, symbol, approved, details) VALUES (?,?,?,?,?,?)')
    .run(mode, now(), `order_check_${kind}`, symbol, d.approved ? 1 : 0, JSON.stringify(d));
  post(mode, cycleId, 'risk', d.approved ? 'approval' : 'rejection',
    d.approved ? `${symbol} ${kind}: all ${d.checks.length} risk checks passed` : `${symbol} ${kind} BLOCKED: ${d.violations.join('; ')}`,
    d, { symbol });
}

export function logRiskEvent(mode: Mode, type: string, details: unknown) {
  getDb().prepare('INSERT INTO risk_events(mode, ts, type, symbol, approved, details) VALUES (?,?,?,?,?,?)').run(mode, now(), type, null, null, JSON.stringify(details));
}

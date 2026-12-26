import crypto from 'node:crypto';
import { config, type Mode } from '../config.js';
import { audit, getSetting, now, setSetting } from '../db.js';

/* ---------------- Risk limits (deterministic, user-controlled only) ---------------- */

export interface RiskLimits {
  maxPositionPct: number; // % of equity per position
  maxExposurePct: number; // % of equity in all positions combined
  maxDailyLossPct: number; // % daily loss that halts new orders
  maxDrawdownPct: number; // % drawdown from peak that halts new orders
  maxRiskPerTradePct: number; // % equity lost if the stop is hit
  maxOpenPositions: number;
  minPrice: number; // no penny stocks
  maxOrdersPerDay: number; // new entry orders per day
  minAvgDollarVolume: number; // liquidity floor
}

export const DEFAULT_LIMITS: RiskLimits = {
  maxPositionPct: 5,
  maxExposurePct: 50,
  maxDailyLossPct: 1,
  maxDrawdownPct: 5,
  maxRiskPerTradePct: 0.5,
  maxOpenPositions: 10,
  minPrice: 5,
  maxOrdersPerDay: 6,
  minAvgDollarVolume: 20_000_000,
};

/** Absolute bounds a human may set. Nothing (human or AI) can exceed these. */
export const LIMIT_BOUNDS: Record<keyof RiskLimits, [number, number]> = {
  maxPositionPct: [0.5, 20],
  maxExposurePct: [5, 100], // never > 100% => never margin
  maxDailyLossPct: [0.25, 5],
  maxDrawdownPct: [1, 25],
  maxRiskPerTradePct: [0.05, 2],
  maxOpenPositions: [1, 30],
  minPrice: [5, 1000], // $5 floor = SEC penny-stock definition
  maxOrdersPerDay: [1, 50],
  minAvgDollarVolume: [1_000_000, 10_000_000_000],
};

export function getLimits(mode: Mode): RiskLimits {
  return { ...DEFAULT_LIMITS, ...getSetting<Partial<RiskLimits>>(`${mode}.limits`, {}) };
}

export function validateLimits(input: Partial<RiskLimits>): { ok: true; limits: RiskLimits } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const out = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof RiskLimits)[]) {
    const v = input[key];
    if (v === undefined) {
      errors.push(`${key} is required`);
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errors.push(`${key} must be a number`);
      continue;
    }
    const [lo, hi] = LIMIT_BOUNDS[key];
    if (v < lo || v > hi) errors.push(`${key} must be between ${lo} and ${hi}`);
    out[key] = v;
  }
  if (out.maxPositionPct > out.maxExposurePct) errors.push('maxPositionPct cannot exceed maxExposurePct');
  return errors.length ? { ok: false, errors } : { ok: true, limits: out };
}

/** Only callable from the authenticated settings route (never from agents). */
export function setLimitsByHuman(mode: Mode, limits: RiskLimits) {
  const before = getLimits(mode);
  setSetting(`${mode}.limits`, limits);
  audit(mode, 'user', 'risk_limits_changed', { before, after: limits });
  if (mode === 'live') {
    // Any change to live limits invalidates the risk acknowledgement => live orders pause until re-verified.
    const act = getLiveActivation();
    if (act.riskAck) {
      setSetting('live.activation', { ...act, riskAck: null, enabled: false });
      audit('live', 'system', 'live_disabled_limits_changed', { reason: 'Risk limits changed; re-verification required' });
    }
  }
}

export function limitsHash(l: RiskLimits) {
  return crypto.createHash('sha256').update(JSON.stringify(l)).digest('hex').slice(0, 16);
}

/* ---------------- Engine settings ---------------- */

export interface EngineSettings {
  autopilot: boolean;
  scanIntervalMin: number;
  monitorIntervalMin: number;
  maxCandidatesResearched: number;
  maxNewTradesPerCycle: number;
  strategyRefreshHours: number;
  targetDeployedStrategies: number;
  startingBalance: number;
  slippageBps: number;
  commissionPerShare: number;
  maxAiCallsPerCycle: number;
  backtestYears: number;
  maxCorrelation: number;
  /** Let the AI strategy lab propose and deploy strategies on its own (off: only the pre-registered search and your suggestions). */
  labAutoRun: boolean;
}

export const DEFAULT_ENGINE: EngineSettings = {
  autopilot: false,
  scanIntervalMin: 30,
  monitorIntervalMin: 5,
  maxCandidatesResearched: 5,
  maxNewTradesPerCycle: 2,
  strategyRefreshHours: 24,
  targetDeployedStrategies: 3,
  startingBalance: 10_000,
  slippageBps: 5,
  commissionPerShare: 0,
  maxAiCallsPerCycle: 12,
  backtestYears: 4,
  maxCorrelation: 0.8,
  labAutoRun: false,
};

export const ENGINE_BOUNDS: Partial<Record<keyof EngineSettings, [number, number]>> = {
  scanIntervalMin: [5, 240],
  monitorIntervalMin: [1, 60],
  maxCandidatesResearched: [1, 15],
  maxNewTradesPerCycle: [0, 10],
  strategyRefreshHours: [1, 168],
  targetDeployedStrategies: [1, 8],
  startingBalance: [100, 100_000_000],
  slippageBps: [0, 100],
  commissionPerShare: [0, 0.05],
  maxAiCallsPerCycle: [0, 50],
  backtestYears: [2, 8],
  maxCorrelation: [0.3, 1],
};

export function getEngineSettings(mode: Mode): EngineSettings {
  return { ...DEFAULT_ENGINE, ...getSetting<Partial<EngineSettings>>(`${mode}.engine`, {}) };
}

export function setEngineSettings(mode: Mode, patch: Partial<EngineSettings>, actor = 'user'): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const cur = getEngineSettings(mode);
  const next: EngineSettings = { ...cur };
  for (const [k, v] of Object.entries(patch) as [keyof EngineSettings, unknown][]) {
    if (!(k in DEFAULT_ENGINE)) continue;
    if (k === 'autopilot' || k === 'labAutoRun') {
      if (typeof v !== 'boolean') errors.push(`${k} must be true/false`);
      else next[k] = v;
      continue;
    }
    const b = ENGINE_BOUNDS[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || (b && (v < b[0] || v > b[1]))) {
      errors.push(`${k} must be a number${b ? ` between ${b[0]} and ${b[1]}` : ''}`);
      continue;
    }
    (next as unknown as Record<string, number>)[k] = v;
  }
  if (errors.length) return { ok: false, errors };
  setSetting(`${mode}.engine`, next);
  audit(mode, actor, 'engine_settings_changed', { before: cur, after: next });
  return { ok: true, errors: [] };
}

/* ---------------- Halts (emergency stop + risk-limit breaches) ---------------- */

export interface HaltState {
  emergency: boolean;
  emergencyAt: string | null;
  emergencyReason: string | null;
  riskHalt: null | { type: 'daily_loss' | 'drawdown'; at: string; reason: string; tradingDay: string };
}

const EMPTY_HALT: HaltState = { emergency: false, emergencyAt: null, emergencyReason: null, riskHalt: null };

export function tradingDayET(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function getHalt(mode: Mode): HaltState {
  const h = { ...EMPTY_HALT, ...getSetting<Partial<HaltState>>(`${mode}.halt`, {}) };
  // A daily-loss halt only lasts for the trading day it happened on. Drawdown halts need a human reset.
  if (h.riskHalt && h.riskHalt.type === 'daily_loss' && h.riskHalt.tradingDay !== tradingDayET()) {
    h.riskHalt = null;
    setSetting(`${mode}.halt`, h);
    audit(mode, 'system', 'daily_loss_halt_expired', {});
  }
  return h;
}

export function setEmergency(mode: Mode, on: boolean, reason: string, actor = 'user') {
  const h = getHalt(mode);
  const next: HaltState = on
    ? { ...h, emergency: true, emergencyAt: now(), emergencyReason: reason }
    : { ...h, emergency: false, emergencyAt: null, emergencyReason: null };
  setSetting(`${mode}.halt`, next);
  audit(mode, actor, on ? 'emergency_stop_on' : 'emergency_stop_off', { reason });
}

export function setRiskHalt(mode: Mode, type: 'daily_loss' | 'drawdown', reason: string) {
  const h = getHalt(mode);
  if (h.riskHalt?.type === type) return;
  setSetting(`${mode}.halt`, { ...h, riskHalt: { type, at: now(), reason, tradingDay: tradingDayET() } });
  audit(mode, 'risk_engine', 'risk_halt', { type, reason });
}

export function clearRiskHalt(mode: Mode, actor = 'user') {
  const h = getHalt(mode);
  setSetting(`${mode}.halt`, { ...h, riskHalt: null });
  audit(mode, actor, 'risk_halt_cleared', { previous: h.riskHalt });
}

export function isHalted(mode: Mode): { halted: boolean; reasons: string[] } {
  const h = getHalt(mode);
  const reasons: string[] = [];
  if (h.emergency) reasons.push(`Emergency stop active${h.emergencyReason ? `: ${h.emergencyReason}` : ''}`);
  if (h.riskHalt) reasons.push(`Risk halt (${h.riskHalt.type}): ${h.riskHalt.reason}`);
  return { halted: reasons.length > 0, reasons };
}

/* ---------------- Peak equity (for drawdown) ---------------- */

export function getPeakEquity(mode: Mode): number | null {
  return getSetting<number | null>(`${mode}.peakEquity`, null);
}
export function updatePeakEquity(mode: Mode, equity: number) {
  const p = getPeakEquity(mode);
  if (p === null || equity > p) setSetting(`${mode}.peakEquity`, equity);
}
export function resetPeakEquity(mode: Mode, equity: number, actor = 'user') {
  setSetting(`${mode}.peakEquity`, equity);
  audit(mode, actor, 'peak_equity_reset', { equity });
}

/* ---------------- Live activation ---------------- */

export interface LiveActivation {
  enabled: boolean;
  verifiedAccount: null | { accountNumber: string; status: string; currency: string; verifiedAt: string; keyFingerprint: string };
  riskAck: null | { hash: string; at: string };
  confirmedAt: string | null;
}

export function getLiveActivation(): LiveActivation {
  return {
    enabled: false,
    verifiedAccount: null,
    riskAck: null,
    confirmedAt: null,
    ...getSetting<Partial<LiveActivation>>('live.activation', {}),
  };
}

export function setLiveActivation(a: LiveActivation) {
  setSetting('live.activation', a);
}

export function keyFingerprint(keyId: string) {
  return crypto.createHash('sha256').update(keyId).digest('hex').slice(0, 12);
}

/**
 * The single source of truth for "may a REAL-MONEY order be sent right now?".
 * Checked by the live broker immediately before every order request.
 */
export function liveOrderGate(): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const a = getLiveActivation();
  if (!config.allowLiveTrading) reasons.push('ALLOW_LIVE_TRADING environment variable is not "true"');
  if (!config.alpaca.live.keyId || !config.alpaca.live.secret) reasons.push('Live Alpaca credentials are not configured');
  if (!a.verifiedAccount) reasons.push('Live account has not been verified');
  else if (a.verifiedAccount.keyFingerprint !== keyFingerprint(config.alpaca.live.keyId))
    reasons.push('Live credentials changed since verification; verify again');
  if (!a.riskAck || a.riskAck.hash !== limitsHash(getLimits('live'))) reasons.push('Live risk limits have not been verified');
  if (!a.confirmedAt) reasons.push('Final live-trading confirmation not given');
  if (!a.enabled) reasons.push('Live trading is not enabled');
  return { allowed: reasons.length === 0, reasons };
}

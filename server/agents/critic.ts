import { askJson, type AiBudget } from '../ai/openai.js';
import type { Mode } from '../config.js';
import type { BacktestResult } from '../engine/backtester.js';
import type { Features } from '../engine/indicators.js';
import { post } from './bus.js';
import type { ResearchNote } from './research.js';
import type { Regime } from './scout.js';
import type { StrategyRow } from './strategy.js';

export interface CriticVerdict {
  approve: boolean;
  reasons: string[];
  confidenceScale: number; // 0..1, can only REDUCE size
  source: 'ai+rules' | 'rules';
}

/**
 * Critic reviews a strategy's backtest. Deterministic qualification is mandatory;
 * the AI critic can add objections (reject) but can never approve a strategy the rules reject.
 */
export async function critiqueStrategy(mode: Mode, cycleId: string, s: StrategyRow, bt: BacktestResult, budget: AiBudget): Promise<CriticVerdict> {
  const reasons = [...bt.reasons, ...bt.overfitWarnings];
  if (reasons.length) {
    post(mode, cycleId, 'critic', 'rejection', `Rejected "${s.name}": ${reasons.join('; ')}`, { strategyId: s.id, reasons });
    return { approve: false, reasons, confidenceScale: 0, source: 'rules' };
  }
  const ai = await askJson<{ approve: boolean; objections: string[] }>(
    'You are the Critic Agent. Your job is to find reasons NOT to deploy a trading strategy: overfitting, too few trades, fragile parameters, regime dependence, unrealistic assumptions. Approve only if the evidence is solid. Output {"approve": boolean, "objections": string[]}.',
    JSON.stringify({ strategy: { name: s.name, template: s.template, params: s.params, rationale: s.rationale }, inSample: bt.inSample, outOfSample: bt.outSample, period: [bt.start, bt.splitDate, bt.end], symbols: bt.symbols.length }),
    budget,
  );
  if (ai.ok && ai.data && ai.data.approve === false) {
    const obj = (ai.data.objections ?? []).map(String);
    post(mode, cycleId, 'critic', 'rejection', `Rejected "${s.name}" (AI review): ${obj.join('; ')}`, { strategyId: s.id, objections: obj }, { aiUsed: true });
    return { approve: false, reasons: obj, confidenceScale: 0, source: 'ai+rules' };
  }
  const note = ai.ok ? (ai.data?.objections ?? []).map(String) : [`AI review unavailable (${ai.error}); deterministic criteria passed`];
  post(mode, cycleId, 'critic', 'approval', `Approved "${s.name}" for deployment. ${note.join('; ')}`, { strategyId: s.id, notes: note }, { aiUsed: ai.ok });
  return { approve: true, reasons: note, confidenceScale: 1, source: ai.ok ? 'ai+rules' : 'rules' };
}

/**
 * Critic reviews a trade proposal. Hard rule rejections first; then the AI critic may
 * reject or reduce size. It can never increase size or override a rule rejection.
 */
export async function critiqueTrade(
  mode: Mode,
  cycleId: string,
  p: { symbol: string; strategy: StrategyRow; features: Features; research: ResearchNote; regime: Regime; stop: number; target: number; price: number },
  budget: AiBudget,
): Promise<CriticVerdict> {
  const hard: string[] = [];
  if (p.regime.label === 'risk_off') hard.push('Market regime is risk-off; no new long entries');
  if (p.regime.label === 'unknown') hard.push('Market regime unknown (SPY data unavailable)');
  if (p.research.newsSentiment <= -0.5) hard.push(`Strongly negative news sentiment (${p.research.newsSentiment.toFixed(2)})`);
  if (p.research.source === 'ai' && p.research.confidence < 0.35) hard.push(`Research confidence too low (${(p.research.confidence * 100).toFixed(0)}%)`);
  if (p.features.atrPct !== null && p.features.atrPct > 0.06) hard.push(`Too volatile (ATR ${(p.features.atrPct * 100).toFixed(1)}% of price)`);
  if (p.features.sma20 && p.features.atr14 && p.price - p.features.sma20 > 3 * p.features.atr14) hard.push('Price extended more than 3 ATR above its 20-day average');
  const rr = (p.target - p.price) / (p.price - p.stop);
  if (!(rr >= 1)) hard.push(`Reward/risk ${rr.toFixed(2)} below 1.0`);
  if (hard.length) {
    post(mode, cycleId, 'critic', 'rejection', `Rejected ${p.symbol}: ${hard.join('; ')}`, { reasons: hard }, { symbol: p.symbol });
    return { approve: false, reasons: hard, confidenceScale: 0, source: 'rules' };
  }
  const ai = await askJson<{ approve: boolean; objections: string[]; sizeScale: number }>(
    'You are the Critic Agent. Challenge this proposed long swing trade. Look for weak evidence, conflicting signals, event risk, crowded or extended moves. Output {"approve": boolean, "objections": string[], "sizeScale": number between 0.25 and 1 (lower when less convinced)}.',
    JSON.stringify({ symbol: p.symbol, strategy: { name: p.strategy.name, template: p.strategy.template, params: p.strategy.params }, entry: p.price, stop: p.stop, target: p.target, technicals: p.features, research: p.research, regime: p.regime }),
    budget,
  );
  let scale = p.regime.label === 'neutral' ? 0.75 : 1;
  if (ai.ok && ai.data) {
    const obj = (ai.data.objections ?? []).map(String);
    if (ai.data.approve === false) {
      post(mode, cycleId, 'critic', 'rejection', `Rejected ${p.symbol} (AI): ${obj.join('; ')}`, { objections: obj }, { symbol: p.symbol, aiUsed: true });
      return { approve: false, reasons: obj, confidenceScale: 0, source: 'ai+rules' };
    }
    const s = Number(ai.data.sizeScale);
    scale = Math.min(scale, Number.isFinite(s) ? Math.max(0.25, Math.min(1, s)) : 1);
    post(mode, cycleId, 'critic', 'approval', `Approved ${p.symbol} at ${(scale * 100).toFixed(0)}% size. Concerns: ${obj.join('; ') || 'none'}`, { objections: obj, scale }, { symbol: p.symbol, aiUsed: true });
    return { approve: true, reasons: obj, confidenceScale: scale, source: 'ai+rules' };
  }
  // Without AI review, trade at reduced size.
  scale = Math.min(scale, 0.5);
  post(mode, cycleId, 'critic', 'approval', `Approved ${p.symbol} on rules only at ${(scale * 100).toFixed(0)}% size (AI review unavailable: ${ai.error})`, { scale }, { symbol: p.symbol });
  return { approve: true, reasons: [`AI review unavailable: ${ai.error}`], confidenceScale: scale, source: 'rules' };
}

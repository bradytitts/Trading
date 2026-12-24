import { askJson, type AiBudget } from '../ai/openai.js';
import type { Mode } from '../config.js';
import { QUALIFICATION, ROBUSTNESS, type BacktestResult } from '../engine/backtester.js';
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

export type Severity = 'critical' | 'major' | 'minor';
export interface CriticIssue {
  severity: Severity;
  issue: string;
  evidence: string;
}

const SEVERITY_GUIDE = `Rate every issue:
- "critical": a concrete, specific defect visible in the numbers provided that makes this clearly unsafe. You MUST quote the number(s) in "evidence". Without specific evidence it is not critical.
- "major": a real, specific weakness worth acting on (it will reduce position size / be watched).
- "minor": general caution.
Generic concerns that apply to every strategy or trade ("past performance does not guarantee future results", "markets can change", "unexpected news could occur", "sample could be larger") are at most "minor". An empty list is a valid answer.
Output {"issues":[{"severity":"critical|major|minor","issue":string,"evidence":string}]}.`;

/** Normalize the model's answer. A "critical" issue without evidence is downgraded to "major". */
export function parseIssues(raw: unknown): CriticIssue[] {
  const list = (raw as { issues?: unknown })?.issues;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10).map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    let severity: Severity = o.severity === 'critical' || o.severity === 'major' ? o.severity : 'minor';
    const evidence = String(o.evidence ?? '').trim();
    if (severity === 'critical' && !/\d/.test(evidence)) severity = 'major'; // must cite a number
    return { severity, issue: String(o.issue ?? '').slice(0, 300), evidence: evidence.slice(0, 300) };
  });
}

const fmtIssues = (xs: CriticIssue[]) => xs.map((i) => `[${i.severity}] ${i.issue}${i.evidence ? ` (${i.evidence})` : ''}`);

/**
 * Critic reviews a strategy's backtest. The deterministic qualification and robustness tests
 * are mandatory. The AI critic then looks for problems those tests could miss; only a
 * critical, evidence-backed issue blocks deployment. It can never approve what the rules reject.
 */
export async function critiqueStrategy(mode: Mode, cycleId: string, s: StrategyRow, bt: BacktestResult, budget: AiBudget): Promise<CriticVerdict> {
  const reasons = [...bt.reasons, ...bt.overfitWarnings];
  if (reasons.length) {
    post(mode, cycleId, 'critic', 'rejection', `Rejected "${s.name}": ${reasons.join('; ')}`, { strategyId: s.id, reasons });
    return { approve: false, reasons, confidenceScale: 0, source: 'rules' };
  }
  const ai = await askJson<unknown>(
    `You are the Critic Agent in a risk-averse trading team. This long-only daily swing strategy ALREADY PASSED automated tests (listed in "alreadyVerified"). Look for specific problems those tests could have missed, e.g. returns dominated by very few trades, implausible win rate vs profit factor, holding periods inconsistent with the hypothesis, out-of-sample far weaker than in-sample. Do not repeat checks that already passed.\n${SEVERITY_GUIDE}`,
    JSON.stringify({
      strategy: { name: s.name, template: s.template, params: s.params, rationale: s.rationale },
      inSample: bt.inSample,
      outOfSample: bt.outSample,
      robustness: bt.robustness,
      period: { start: bt.start, outOfSampleFrom: bt.splitDate, end: bt.end },
      symbols: bt.symbols.length,
      alreadyVerified: {
        outOfSample: `>= ${QUALIFICATION.minOosTrades} trades, profit factor >= ${QUALIFICATION.minOosProfitFactor}, expectancy >= ${QUALIFICATION.minOosExpectancyPct}%/trade after costs, max drawdown <= ${QUALIFICATION.maxOosDrawdownPct}%`,
        overfitting: `in-sample PF not more than ${QUALIFICATION.maxIsOosPfRatio}x out-of-sample PF; profits spread over >= 3 symbols`,
        robustness: `profitable in >= ${ROBUSTNESS.minProfitablePeriods} of ${ROBUSTNESS.periods} out-of-sample periods; >= ${ROBUSTNESS.minNeighborPassRate * 100}% of variants with each parameter nudged ±${ROBUSTNESS.paramShift * 100}% stay profitable`,
        costs: 'slippage and fees included; entries at next day open (no look-ahead)',
      },
    }),
    budget,
  );
  if (!ai.ok) {
    const note = [`AI review unavailable (${ai.error}); all automated tests passed`];
    post(mode, cycleId, 'critic', 'approval', `Approved "${s.name}" for deployment. ${note[0]}`, { strategyId: s.id, notes: note });
    return { approve: true, reasons: note, confidenceScale: 1, source: 'rules' };
  }
  const issues = parseIssues(ai.data);
  const critical = issues.filter((i) => i.severity === 'critical');
  if (critical.length) {
    const r = fmtIssues(critical);
    post(mode, cycleId, 'critic', 'rejection', `Rejected "${s.name}" (AI review, critical issue): ${r.join('; ')}`, { strategyId: s.id, issues }, { aiUsed: true });
    return { approve: false, reasons: r, confidenceScale: 0, source: 'ai+rules' };
  }
  const notes = fmtIssues(issues);
  post(mode, cycleId, 'critic', 'approval', `Approved "${s.name}" for deployment. ${notes.length ? `Notes: ${notes.join('; ')}` : 'No issues found.'}`, { strategyId: s.id, issues }, { aiUsed: true });
  return { approve: true, reasons: notes, confidenceScale: 1, source: 'ai+rules' };
}

/**
 * Critic reviews a trade proposal. Hard rule rejections first. The AI critic can reject only
 * on a critical, evidence-backed issue; each major issue reduces position size. It can never
 * increase size or override a rule rejection.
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
  let scale = p.regime.label === 'neutral' ? 0.75 : 1;
  const ai = await askJson<unknown>(
    `You are the Critic Agent. Review this proposed long swing trade from a strategy that passed out-of-sample testing. The deterministic risk engine already enforces position size, stop-loss, liquidity, volatility and market-regime rules. Look for specific red flags in the data: thesis-breaking company news, conflicting signals, an event that could gap the price through the stop.\n${SEVERITY_GUIDE}`,
    JSON.stringify({ symbol: p.symbol, strategy: { name: p.strategy.name, template: p.strategy.template, params: p.strategy.params }, entry: p.price, stop: p.stop, target: p.target, technicals: p.features, research: p.research, regime: p.regime }),
    budget,
  );
  if (!ai.ok) {
    // Without AI review, trade at reduced size.
    scale = Math.min(scale, 0.5);
    post(mode, cycleId, 'critic', 'approval', `Approved ${p.symbol} on rules only at ${(scale * 100).toFixed(0)}% size (AI review unavailable: ${ai.error})`, { scale }, { symbol: p.symbol });
    return { approve: true, reasons: [`AI review unavailable: ${ai.error}`], confidenceScale: scale, source: 'rules' };
  }
  const issues = parseIssues(ai.data);
  const critical = issues.filter((i) => i.severity === 'critical');
  if (critical.length) {
    const r = fmtIssues(critical);
    post(mode, cycleId, 'critic', 'rejection', `Rejected ${p.symbol} (AI, critical): ${r.join('; ')}`, { issues }, { symbol: p.symbol, aiUsed: true });
    return { approve: false, reasons: r, confidenceScale: 0, source: 'ai+rules' };
  }
  const majors = issues.filter((i) => i.severity === 'major').length;
  scale = Math.max(0.25, scale * Math.pow(0.75, majors));
  const notes = fmtIssues(issues);
  post(mode, cycleId, 'critic', 'approval', `Approved ${p.symbol} at ${(scale * 100).toFixed(0)}% size${majors ? ` (reduced for ${majors} major concern(s))` : ''}. ${notes.length ? `Notes: ${notes.join('; ')}` : 'No issues found.'}`, { issues, scale }, { symbol: p.symbol, aiUsed: true });
  return { approve: true, reasons: notes, confidenceScale: scale, source: 'ai+rules' };
}

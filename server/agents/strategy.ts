import { getDb, newId, now, parseJson } from '../db.js';
import type { Overlay } from '../data/altdata.js';
import { askJson, type AiBudget } from '../ai/openai.js';
import type { Mode } from '../config.js';
import { randomParams, sanitizeParams, TEMPLATES, dailyTemplates } from '../engine/strategies.js';
import { post } from './bus.js';

export interface StrategyRow {
  id: string;
  mode: Mode;
  name: string;
  template: string;
  params: Record<string, number>;
  status: 'proposed' | 'testing' | 'rejected' | 'deployed' | 'retired';
  rationale: string | null;
  created_by: string;
  created_at: string;
  deployed_at: string | null;
  retired_at: string | null;
  status_reason: string | null;
  backtest_id: string | null;
  ai_used: number;
  /** Research-data filters/ranking the strategy was tested with (null = none). */
  overlay: Overlay | null;
}

export function loadStrategies(mode: Mode, status?: StrategyRow['status']): StrategyRow[] {
  const rows = (status
    ? getDb().prepare('SELECT * FROM strategies WHERE mode = ? AND status = ? ORDER BY created_at DESC').all(mode, status)
    : getDb().prepare('SELECT * FROM strategies WHERE mode = ? ORDER BY created_at DESC').all(mode)) as (Omit<StrategyRow, 'params' | 'overlay'> & { params: string; overlay: string | null })[];
  return rows.map((r) => ({ ...r, params: parseJson(r.params, {}), overlay: parseJson<Overlay | null>(r.overlay, null) }));
}

export function setStrategyStatus(mode: Mode, id: string, status: StrategyRow['status'], reason: string, extra: { backtestId?: string } = {}) {
  const ts = now();
  getDb()
    .prepare(`UPDATE strategies SET status = ?, status_reason = ?,
      deployed_at = CASE WHEN ? = 'deployed' THEN ? ELSE deployed_at END,
      retired_at = CASE WHEN ? = 'retired' THEN ? ELSE retired_at END,
      backtest_id = COALESCE(?, backtest_id) WHERE id = ? AND mode = ?`)
    .run(status, reason, status, ts, status, ts, extra.backtestId ?? null, id, mode);
}

/** created_by value for strategies the user suggested. */
export const USER_CREATOR = 'you';

export function pendingUserSuggestions(mode: Mode): StrategyRow[] {
  return loadStrategies(mode, 'proposed').filter((s) => s.created_by === USER_CREATOR).reverse();
}

/** Insert a validated strategy row (status 'proposed'). */
export function insertStrategy(mode: Mode, p: { template: string; params: Record<string, number>; name?: string; rationale: string; createdBy: string; aiUsed: boolean; overlay?: Overlay | null }): StrategyRow {
  const id = newId('strat');
  const name = (p.name || `${TEMPLATES[p.template].name} ${id.slice(-4)}`).slice(0, 80);
  getDb()
    .prepare('INSERT INTO strategies(id, mode, name, template, params, status, rationale, created_by, created_at, ai_used, overlay) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, mode, name, p.template, JSON.stringify(p.params), 'proposed', p.rationale, p.createdBy, now(), p.aiUsed ? 1 : 0, p.overlay ? JSON.stringify(p.overlay) : null);
  return loadStrategies(mode).find((x) => x.id === id)!;
}

export type Interpretation =
  | { fits: true; template: string; params: Record<string, unknown>; name: string; interpretation: string; notIncluded: string[] }
  | { fits: false; explanation: string };

/**
 * Strategy Agent: translate a plain-English idea into one of the tested templates.
 * It must say what it could not include, and refuse ideas that do not fit, rather than fake them.
 */
export async function interpretSuggestion(text: string, budget: AiBudget): Promise<{ ok: true; data: Interpretation } | { ok: false; error: string }> {
  const templates = dailyTemplates().map((t) => ({ id: t.id, name: t.name, description: t.description, params: t.params }));
  const ai = await askJson<Record<string, unknown>>(
    `You are the Strategy Agent. A user describes a stock-trading idea in plain English. Translate it into ONE of the provided templates with parameters inside the allowed ranges. The system can only trade long (buy, then sell) on daily price/volume bars of large US stocks, with a stop-loss, a take-profit and a maximum holding time. It CAN compare a stock with a fixed partner stock in the same industry via the pairs_reversion template (use it for statistical arbitrage / pairs trading / relative value ideas, and list the short leg under notIncluded). It CAN trade ICT-style liquidity sweeps, market structure shifts and fair value gaps on daily bars, long side only, via the ict_sweep_fvg template (killzones, Silver Bullet and other intraday timing cannot be included). It CAN buy after company insiders (executives/directors) buy their own stock, via the insider_buy template (SEC Form 4 data). It has NO earnings, news-based, intraday, options, shorting or leverage capability.
If the core of the idea fits a template, output {"fits":true,"template":id,"name":short name,"interpretation":"one or two plain sentences, for a beginner, saying exactly what the rules will do","notIncluded":["parts of the idea that cannot be implemented"],"params":{...}}.
If the core of the idea cannot be expressed by any template, output {"fits":false,"explanation":"plain-English reason, and the closest thing the app can test instead"}. Never pretend an idea is implemented when it is not.`,
    JSON.stringify({ idea: text, templates }),
    budget,
  );
  if (!ai.ok || !ai.data) return { ok: false, error: ai.error ?? 'no answer' };
  const d = ai.data;
  if (d.fits === true && typeof d.template === 'string' && TEMPLATES[d.template]) {
    return {
      ok: true,
      data: {
        fits: true,
        template: d.template,
        params: (d.params ?? {}) as Record<string, unknown>,
        name: String(d.name ?? '').slice(0, 60),
        interpretation: String(d.interpretation ?? '').slice(0, 600),
        notIncluded: Array.isArray(d.notIncluded) ? d.notIncluded.map(String).slice(0, 8) : [],
      },
    };
  }
  return { ok: true, data: { fits: false, explanation: String(d.explanation ?? 'This idea does not fit any of the strategy types the app can test.').slice(0, 600) } };
}

interface Proposal {
  template: string;
  name?: string;
  hypothesis?: string;
  params: Record<string, unknown>;
}

/** Strategy Agent: proposes new hypotheses (AI) or sampled variants (rules fallback). */
export async function proposeStrategies(mode: Mode, cycleId: string, count: number, budget: AiBudget): Promise<StrategyRow[]> {
  const history = loadStrategies(mode).slice(0, 30).map((s) => {
    const bt = s.backtest_id ? (getDb().prepare('SELECT out_sample, in_sample FROM backtests WHERE id = ?').get(s.backtest_id) as { out_sample: string; in_sample: string } | undefined) : undefined;
    return { template: s.template, params: s.params, status: s.status, reason: s.status_reason, outOfSample: bt ? parseJson(bt.out_sample, null) : null };
  });
  const templates = dailyTemplates().map((t) => ({ id: t.id, description: t.description, params: t.params }));
  const ai = await askJson<{ proposals: Proposal[] }>(
    'You are the Strategy Agent. Propose long-only daily-bar swing strategies using ONLY the provided templates and parameter ranges. Prefer robust, simple parameter choices over tuned ones; avoid repeating rejected ideas. Output {"proposals":[{"template","name","hypothesis","params":{...}}]}.',
    JSON.stringify({ count, templates, previousStrategies: history }),
    budget,
  );
  const proposals: (Proposal & { aiUsed: boolean })[] = [];
  if (ai.ok && Array.isArray(ai.data?.proposals)) {
    for (const p of ai.data!.proposals.slice(0, count)) proposals.push({ ...p, aiUsed: true });
  }
  const ids = dailyTemplates().map((t) => t.id);
  while (proposals.length < count) {
    const template = ids[Math.floor(Math.random() * ids.length)];
    proposals.push({ template, params: randomParams(template), hypothesis: `Rule-based variant of ${TEMPLATES[template].name} (AI unavailable: ${ai.error ?? 'n/a'})`, aiUsed: false });
  }
  const created: StrategyRow[] = [];
  for (const p of proposals) {
    const s = sanitizeParams(p.template, p.params ?? {});
    if (!s.ok) {
      post(mode, cycleId, 'strategy', 'rejection', `Discarded invalid proposal (${p.template}): ${s.error}`, p, { aiUsed: p.aiUsed });
      continue;
    }
    const rationale = [p.hypothesis ?? '', ...s.notes].filter(Boolean).join(' | ');
    const row = insertStrategy(mode, { template: p.template, params: s.params, name: p.name, rationale, createdBy: p.aiUsed ? 'strategy-agent (AI)' : 'strategy-agent (rules)', aiUsed: p.aiUsed });
    post(mode, cycleId, 'strategy', 'proposal', `Proposed "${row.name}" (${p.template}): ${p.hypothesis ?? ''}`, { id: row.id, params: s.params, notes: s.notes }, { aiUsed: p.aiUsed });
    created.push(row);
  }
  return created;
}

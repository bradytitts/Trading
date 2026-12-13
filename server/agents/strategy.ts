import { getDb, newId, now, parseJson } from '../db.js';
import { askJson, type AiBudget } from '../ai/openai.js';
import type { Mode } from '../config.js';
import { randomParams, sanitizeParams, TEMPLATES } from '../engine/strategies.js';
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
}

export function loadStrategies(mode: Mode, status?: StrategyRow['status']): StrategyRow[] {
  const rows = (status
    ? getDb().prepare('SELECT * FROM strategies WHERE mode = ? AND status = ? ORDER BY created_at DESC').all(mode, status)
    : getDb().prepare('SELECT * FROM strategies WHERE mode = ? ORDER BY created_at DESC').all(mode)) as (Omit<StrategyRow, 'params'> & { params: string })[];
  return rows.map((r) => ({ ...r, params: parseJson(r.params, {}) }));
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
  const templates = Object.values(TEMPLATES).map((t) => ({ id: t.id, description: t.description, params: t.params }));
  const ai = await askJson<{ proposals: Proposal[] }>(
    'You are the Strategy Agent. Propose long-only daily-bar swing strategies using ONLY the provided templates and parameter ranges. Prefer robust, simple parameter choices over tuned ones; avoid repeating rejected ideas. Output {"proposals":[{"template","name","hypothesis","params":{...}}]}.',
    JSON.stringify({ count, templates, previousStrategies: history }),
    budget,
  );
  const proposals: (Proposal & { aiUsed: boolean })[] = [];
  if (ai.ok && Array.isArray(ai.data?.proposals)) {
    for (const p of ai.data!.proposals.slice(0, count)) proposals.push({ ...p, aiUsed: true });
  }
  const ids = Object.keys(TEMPLATES);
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
    const id = newId('strat');
    const name = (p.name || `${TEMPLATES[p.template].name} ${id.slice(-4)}`).slice(0, 80);
    const rationale = [p.hypothesis ?? '', ...s.notes].filter(Boolean).join(' | ');
    getDb()
      .prepare('INSERT INTO strategies(id, mode, name, template, params, status, rationale, created_by, created_at, ai_used) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, mode, name, p.template, JSON.stringify(s.params), 'proposed', rationale, p.aiUsed ? 'strategy-agent (AI)' : 'strategy-agent (rules)', now(), p.aiUsed ? 1 : 0);
    post(mode, cycleId, 'strategy', 'proposal', `Proposed "${name}" (${p.template}): ${p.hypothesis ?? ''}`, { id, params: s.params, notes: s.notes }, { aiUsed: p.aiUsed });
    created.push(loadStrategies(mode).find((x) => x.id === id)!);
  }
  return created;
}

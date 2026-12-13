import { config } from '../config.js';
import { httpJson } from '../broker/http.js';

export interface LlmResult<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
  model: string | null;
  tokens: number;
}

type Completer = (system: string, user: string) => Promise<LlmResult<unknown>>;

let override: Completer | null = null;
/** Tests only. */
export function setLlmOverride(fn: Completer | null) {
  override = fn;
}

export function aiAvailable(): boolean {
  return Boolean(override || config.openaiKey);
}

/** Per-cycle budget so a runaway loop can't burn through API credit. */
export class AiBudget {
  used = 0;
  constructor(public readonly max: number) {}
  take(): boolean {
    if (this.used >= this.max) return false;
    this.used++;
    return true;
  }
}

/**
 * Ask the model for a JSON object. Returns ok:false (never throws) when AI is
 * unavailable, so callers can fall back to rule-based logic and label it.
 */
export async function askJson<T>(system: string, user: string, budget?: AiBudget): Promise<LlmResult<T>> {
  if (override) return (await override(system, user)) as LlmResult<T>;
  if (!config.openaiKey) return { ok: false, data: null, error: 'OPENAI_API_KEY not configured', model: null, tokens: 0 };
  if (budget && !budget.take()) return { ok: false, data: null, error: 'AI call budget for this cycle exhausted', model: null, tokens: 0 };
  try {
    const res = await httpJson<{ choices: { message: { content: string } }[]; usage?: { total_tokens: number }; model: string }>(
      'https://api.openai.com/v1/chat/completions',
      {
        method: 'POST',
        retries: 2,
        timeoutMs: 60_000,
        service: 'openai',
        headers: { Authorization: `Bearer ${config.openaiKey}` },
        body: {
          model: config.openaiModel,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: `${system}\nAlways answer with a single JSON object. Never invent numbers that are not in the provided data.` },
            { role: 'user', content: user },
          ],
        },
      },
    );
    const content = res.choices?.[0]?.message?.content ?? '';
    return { ok: true, data: JSON.parse(content) as T, error: null, model: res.model, tokens: res.usage?.total_tokens ?? 0 };
  } catch (e) {
    return { ok: false, data: null, error: (e as Error).message, model: null, tokens: 0 };
  }
}

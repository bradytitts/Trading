import { BrokerError } from './types.js';
import { recordError, recordOk } from '../health.js';

export interface HttpOptions {
  method?: string;
  headers: Record<string, string>;
  body?: unknown;
  /** Only idempotent requests are retried automatically. Order submission is never blindly retried. */
  retries?: number;
  service: string;
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function httpJson<T>(url: string, opts: HttpOptions): Promise<T> {
  const method = opts.method ?? 'GET';
  const retries = opts.retries ?? (method === 'GET' ? 3 : 0);
  let attempt = 0;
  for (;;) {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json', ...opts.headers },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      });
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!res.ok) {
        const msg = typeof data === 'object' && data && 'message' in data ? String((data as { message: unknown }).message) : text.slice(0, 200);
        const retriable = res.status === 429 || res.status >= 500;
        throw new BrokerError(`${method} ${new URL(url).pathname} -> ${res.status}: ${msg}`, res.status, retriable, data);
      }
      recordOk(opts.service, Date.now() - started);
      return data as T;
    } catch (e) {
      const err =
        e instanceof BrokerError
          ? e
          : new BrokerError(`${method} ${new URL(url).pathname} failed: ${(e as Error).message}`, null, true);
      // 4xx client errors (other than 429) mean the service is reachable; don't mark it unhealthy.
      if (err.status === null || err.retriable) recordError(opts.service, err.message);
      else recordOk(opts.service, Date.now() - started);
      if (err.retriable && attempt < retries) {
        attempt++;
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw err;
    }
  }
}

export type Mode = 'paper' | 'live';

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

const TOKEN_KEY = 'atl-token';
export const setToken = (t: string | null) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? 'GET',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-atl-client': '1',
      ...(localStorage.getItem(TOKEN_KEY) ? { authorization: `Bearer ${localStorage.getItem(TOKEN_KEY)}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (res.status === 401 && !path.startsWith('/auth')) {
    setToken(null);
    onUnauthorized?.();
  }
  if (!res.ok) throw new ApiError(data?.error ?? (data?.problems ? data.problems.join('; ') : `Request failed (${res.status})`), res.status);
  return data as T;
}

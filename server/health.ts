export interface ServiceHealth {
  service: string;
  ok: boolean | null;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  latencyMs: number | null;
  calls: number;
  failures: number;
}

const services = new Map<string, ServiceHealth>();

function get(service: string): ServiceHealth {
  let s = services.get(service);
  if (!s) {
    s = { service, ok: null, lastOkAt: null, lastErrorAt: null, lastError: null, latencyMs: null, calls: 0, failures: 0 };
    services.set(service, s);
  }
  return s;
}

export function recordOk(service: string, latencyMs: number) {
  const s = get(service);
  s.ok = true;
  s.lastOkAt = new Date().toISOString();
  s.latencyMs = latencyMs;
  s.calls++;
}

export function recordError(service: string, err: string) {
  const s = get(service);
  s.ok = false;
  s.lastErrorAt = new Date().toISOString();
  s.lastError = err.slice(0, 300);
  s.calls++;
  s.failures++;
}

export function allHealth(): ServiceHealth[] {
  return [...services.values()];
}

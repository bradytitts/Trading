import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config.js';

const COOKIE = 'atl_session';
const TTL_MS = 30 * 24 * 3600_000;
const secret = config.sessionSecret || crypto.randomBytes(32).toString('hex'); // random per boot if unset (dev)

function sign(payload: string) {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

export function passwordMatches(input: unknown): boolean {
  if (typeof input !== 'string' || !config.appPassword) return false;
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(config.appPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Issues a session token. It is set as a cookie AND returned to the client, which keeps
 * it in localStorage and sends it as a Bearer header: iPhone Home Screen web apps do not
 * always keep cookies, which otherwise causes a login loop.
 */
export function issueSession(res: Response): string {
  const exp = String(Date.now() + TTL_MS);
  const token = `${exp}.${sign(exp)}`;
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${TTL_MS / 1000}${config.production ? '; Secure' : ''}`);
  return token;
}

export function clearSession(res: Response) {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${config.production ? '; Secure' : ''}`);
}

function validToken(token: string | undefined): boolean {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig) return false;
  const expected = sign(exp);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Number(exp) > Date.now();
}

export function isAuthed(req: Request): boolean {
  const h = req.headers.authorization;
  const bearer = h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
  return validToken(bearer) || validToken(parseCookies(req.headers.cookie)[COOKIE]);
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!isAuthed(req)) return res.status(401).json({ error: 'Not logged in' });
  // CSRF defence: state-changing requests must come from our own frontend.
  if (req.method !== 'GET' && req.headers['x-atl-client'] !== '1') return res.status(403).json({ error: 'Missing client header' });
  next();
}

/* Simple in-memory brute-force protection for the login endpoint. */
const attempts = new Map<string, { n: number; first: number }>();
export function loginAllowed(ip: string): boolean {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.first > 15 * 60_000) return true;
  return a.n < 10;
}
export function recordLoginFailure(ip: string) {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.first > 15 * 60_000) attempts.set(ip, { n: 1, first: Date.now() });
  else a.n++;
}

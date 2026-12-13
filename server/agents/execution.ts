import crypto from 'node:crypto';
import { audit, getDb, now } from '../db.js';
import type { Mode } from '../config.js';
import { BrokerError, type BrokerOrder, type OrderRequest } from '../broker/types.js';
import type { ModeContext } from '../engine/context.js';
import { post } from './bus.js';

export const TERMINAL = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced', 'submit_failed', 'done_for_day']);
export const OPEN_LIKE = (s: string) => !TERMINAL.has(s);

export function makeClientOrderId(mode: Mode, purpose: string, key: string) {
  const h = crypto.createHash('sha256').update(`${mode}|${purpose}|${key}`).digest('hex').slice(0, 20);
  return `atl-${mode === 'live' ? 'L' : 'P'}-${purpose.slice(0, 4)}-${h}`;
}

export interface OrderMeta {
  purpose: 'entry' | 'exit' | 'protective_stop' | 'liquidation';
  tradeId: string | null;
  key: string; // idempotency key
}

export interface OrderRow {
  id: number;
  mode: Mode;
  client_order_id: string;
  broker_order_id: string | null;
  parent_broker_order_id: string | null;
  trade_id: string | null;
  symbol: string;
  side: string;
  qty: number;
  type: string;
  order_class: string | null;
  leg: string | null;
  purpose: string;
  status: string;
  filled_qty: number;
  filled_avg_price: number | null;
  limit_price: number | null;
  stop_price: number | null;
  submitted_at: string | null;
  filled_at: string | null;
  updated_at: string;
  error: string | null;
}

export function getOrderRow(mode: Mode, clientOrderId: string): OrderRow | undefined {
  return getDb().prepare('SELECT * FROM orders WHERE mode = ? AND client_order_id = ?').get(mode, clientOrderId) as OrderRow | undefined;
}

function legName(o: BrokerOrder): string | null {
  if (o.type === 'stop' || o.type === 'stop_limit' || o.type === 'trailing_stop') return 'stop_loss';
  if (o.type === 'limit') return 'take_profit';
  return null;
}

/** Write the broker's view of an order (and its bracket legs) into our records. */
export function upsertBrokerOrder(mode: Mode, o: BrokerOrder, meta: { purpose: string; tradeId: string | null; parentId?: string | null; leg?: string | null }) {
  const db = getDb();
  const ts = now();
  const existing = db.prepare('SELECT id FROM orders WHERE mode = ? AND (client_order_id = ? OR broker_order_id = ?)').get(mode, o.clientOrderId, o.id) as { id: number } | undefined;
  if (existing) {
    db.prepare(`UPDATE orders SET broker_order_id = ?, client_order_id = ?, status = ?, filled_qty = ?, filled_avg_price = ?, limit_price = ?, stop_price = ?,
      submitted_at = COALESCE(submitted_at, ?), filled_at = ?, updated_at = ?, raw = ? WHERE id = ?`)
      .run(o.id, o.clientOrderId, o.status, o.filledQty, o.filledAvgPrice, o.limitPrice, o.stopPrice, o.submittedAt, o.filledAt, ts, JSON.stringify(o.raw ?? null), existing.id);
  } else {
    db.prepare(`INSERT INTO orders(mode, client_order_id, broker_order_id, parent_broker_order_id, trade_id, symbol, side, qty, type, order_class, leg, purpose, status,
      filled_qty, filled_avg_price, limit_price, stop_price, submitted_at, filled_at, updated_at, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(mode, o.clientOrderId, o.id, meta.parentId ?? null, meta.tradeId, o.symbol, o.side, o.qty, o.type, o.orderClass, meta.leg ?? null, meta.purpose, o.status,
        o.filledQty, o.filledAvgPrice, o.limitPrice, o.stopPrice, o.submittedAt, o.filledAt, ts, JSON.stringify(o.raw ?? null));
  }
  for (const leg of o.legs) {
    upsertBrokerOrder(mode, leg, { purpose: 'bracket_leg', tradeId: meta.tradeId, parentId: o.id, leg: legName(leg) });
  }
}

export type SubmitOutcome =
  | { status: 'submitted'; order: BrokerOrder; clientOrderId: string }
  | { status: 'duplicate'; clientOrderId: string; existing: OrderRow }
  | { status: 'rejected'; clientOrderId: string; error: string }
  | { status: 'unknown'; clientOrderId: string; error: string };

/**
 * Idempotent order submission:
 *  1. A row is written first with a deterministic client_order_id (UNIQUE) — a second attempt with
 *     the same intent is refused locally.
 *  2. Alpaca also rejects duplicate client_order_ids.
 *  3. If the network fails mid-request we look the order up by client_order_id instead of re-sending.
 */
export async function submitTracked(ctx: ModeContext, cycleId: string | null, req: Omit<OrderRequest, 'clientOrderId'>, meta: OrderMeta): Promise<SubmitOutcome> {
  const db = getDb();
  const mode = ctx.mode;
  const clientOrderId = makeClientOrderId(mode, meta.purpose, meta.key);
  const existing = getOrderRow(mode, clientOrderId);
  if (existing) {
    post(mode, cycleId, 'execution', 'warning', `Duplicate order prevented for ${req.symbol} (${meta.purpose}); existing order status ${existing.status}`, { clientOrderId }, { symbol: req.symbol });
    return { status: 'duplicate', clientOrderId, existing };
  }
  db.prepare(`INSERT INTO orders(mode, client_order_id, trade_id, symbol, side, qty, type, order_class, purpose, status, limit_price, stop_price, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(mode, clientOrderId, meta.tradeId, req.symbol, req.side, req.qty, req.type, req.bracket ? 'bracket' : 'simple', meta.purpose, 'pending_submit',
      req.limitPrice ?? null, req.stopPrice ?? req.bracket?.stopLoss ?? null, now());
  audit(mode, 'execution', 'order_submit_attempt', { clientOrderId, ...req, purpose: meta.purpose, tradeId: meta.tradeId });
  try {
    const order = await ctx.broker.submitOrder({ ...req, clientOrderId });
    upsertBrokerOrder(mode, order, { purpose: meta.purpose, tradeId: meta.tradeId });
    audit(mode, 'execution', 'order_submitted', { clientOrderId, brokerOrderId: order.id, status: order.status });
    post(mode, cycleId, 'execution', 'action',
      `${req.side.toUpperCase()} ${req.qty} ${req.symbol} ${req.type}${req.bracket ? ` (bracket: stop $${req.bracket.stopLoss.toFixed(2)}, target $${req.bracket.takeProfit.toFixed(2)})` : ''} → broker status: ${order.status}`,
      { clientOrderId, brokerOrderId: order.id, purpose: meta.purpose }, { symbol: req.symbol });
    return { status: 'submitted', order, clientOrderId };
  } catch (e) {
    const err = e as BrokerError;
    const ambiguous = !(err instanceof BrokerError) || err.status === null || err.status >= 500 || /client_order_id/i.test(err.message);
    if (ambiguous && !/LIVE ORDER BLOCKED/.test(err.message)) {
      try {
        const found = await ctx.broker.getOrderByClientId(clientOrderId);
        if (found) {
          upsertBrokerOrder(mode, found, { purpose: meta.purpose, tradeId: meta.tradeId });
          post(mode, cycleId, 'execution', 'action', `Order for ${req.symbol} confirmed at broker after a connection error (status ${found.status})`, { clientOrderId }, { symbol: req.symbol });
          return { status: 'submitted', order: found, clientOrderId };
        }
      } catch {
        /* still unknown; reconciliation will resolve it */
      }
      db.prepare("UPDATE orders SET status = 'pending_submit', error = ?, updated_at = ? WHERE mode = ? AND client_order_id = ?").run(err.message, now(), mode, clientOrderId);
      post(mode, cycleId, 'execution', 'warning', `Order state for ${req.symbol} unknown after error: ${err.message}. Will reconcile; will NOT resend.`, { clientOrderId }, { symbol: req.symbol });
      return { status: 'unknown', clientOrderId, error: err.message };
    }
    db.prepare("UPDATE orders SET status = 'submit_failed', error = ?, updated_at = ? WHERE mode = ? AND client_order_id = ?").run(err.message, now(), mode, clientOrderId);
    audit(mode, 'execution', 'order_rejected', { clientOrderId, error: err.message });
    post(mode, cycleId, 'execution', 'error', `Order for ${req.symbol} rejected: ${err.message}`, { clientOrderId }, { symbol: req.symbol });
    return { status: 'rejected', clientOrderId, error: err.message };
  }
}

/** Cancel open orders for a symbol on the sell side (bracket legs, stops) and wait until they are gone. */
export async function cancelSellOrdersFor(ctx: ModeContext, symbol: string): Promise<boolean> {
  const open = (await ctx.broker.getOrders('open')).flatMap((o) => [o, ...o.legs]).filter((o) => o.symbol === symbol && o.side === 'sell' && OPEN_LIKE(o.status));
  for (const o of open) await ctx.broker.cancelOrder(o.id);
  for (let i = 0; i < 12; i++) {
    const still = (await ctx.broker.getOrders('open')).flatMap((o) => [o, ...o.legs]).filter((o) => o.symbol === symbol && o.side === 'sell' && OPEN_LIKE(o.status));
    if (!still.length) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Emergency stop helper: cancel "eligible" orders = open BUY orders (new entries).
 * Protective sell stops / bracket legs on existing positions are deliberately kept.
 */
export async function cancelEntryOrders(ctx: ModeContext, cycleId: string | null): Promise<{ cancelled: string[]; errors: string[] }> {
  const cancelled: string[] = [];
  const errors: string[] = [];
  const open = await ctx.broker.getOrders('open');
  for (const o of open) {
    // A filled bracket parent is returned with its open legs; it is not an entry to cancel
    // (cancelling it could take the protective stop with it).
    if (o.side !== 'buy' || !OPEN_LIKE(o.status)) continue;
    try {
      await ctx.broker.cancelOrder(o.id);
      cancelled.push(`${o.symbol} ${o.qty} (${o.id})`);
    } catch (e) {
      errors.push(`${o.symbol}: ${(e as Error).message}`);
    }
  }
  post(ctx.mode, cycleId, 'execution', 'action', `Emergency stop: cancelled ${cancelled.length} open entry order(s); protective stops on existing positions were kept.${errors.length ? ` Errors: ${errors.join('; ')}` : ''}`, { cancelled, errors });
  return { cancelled, errors };
}

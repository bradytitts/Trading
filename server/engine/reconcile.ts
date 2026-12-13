import { audit, getDb, now } from '../db.js';
import type { BrokerOrder } from '../broker/types.js';
import type { ModeContext } from './context.js';
import { OPEN_LIKE, upsertBrokerOrder, type OrderRow } from '../agents/execution.js';
import { post } from '../agents/bus.js';
import { tradesByStatus, updateTrade } from './trades.js';

/**
 * Brokerage reconciliation: the broker is the source of truth. Local order and trade
 * records are updated from it; discrepancies are logged, never papered over.
 */
export async function reconcile(ctx: ModeContext, cycleId: string | null) {
  const mode = ctx.mode;
  const db = getDb();
  const discrepancies: string[] = [];
  let updated = 0;

  const recent = await ctx.broker.getOrders('all', 500);
  const byClient = new Map<string, BrokerOrder>();
  const byId = new Map<string, BrokerOrder>();
  const index = (o: BrokerOrder) => {
    byClient.set(o.clientOrderId, o);
    byId.set(o.id, o);
    o.legs.forEach(index);
  };
  recent.forEach(index);

  const local = db.prepare("SELECT * FROM orders WHERE mode = ? AND status NOT IN ('filled','canceled','expired','rejected','submit_failed','done_for_day')").all(mode) as OrderRow[];
  for (const row of local) {
    let bo = (row.broker_order_id && byId.get(row.broker_order_id)) || byClient.get(row.client_order_id) || null;
    try {
      if (!bo && row.broker_order_id) bo = await ctx.broker.getOrder(row.broker_order_id);
      if (!bo) bo = await ctx.broker.getOrderByClientId(row.client_order_id);
    } catch (e) {
      discrepancies.push(`Could not look up order ${row.client_order_id}: ${(e as Error).message}`);
      continue;
    }
    if (!bo) {
      if (row.status === 'pending_submit' && Date.now() - Date.parse(row.updated_at) > 120_000) {
        db.prepare("UPDATE orders SET status = 'submit_failed', error = COALESCE(error, 'Not found at broker'), updated_at = ? WHERE id = ?").run(now(), row.id);
        discrepancies.push(`Order ${row.client_order_id} (${row.symbol}) never reached the broker; marked failed (not resent)`);
        updated++;
      }
      continue;
    }
    // Replaced orders (e.g. a raised stop) point at their replacement.
    if (bo.status === 'replaced') {
      const raw = bo.raw as { replaced_by?: string } | null;
      if (raw?.replaced_by) {
        try {
          const rep = await ctx.broker.getOrder(raw.replaced_by);
          db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run('replaced', now(), row.id);
          upsertBrokerOrder(mode, rep, { purpose: row.purpose, tradeId: row.trade_id, parentId: row.parent_broker_order_id, leg: row.leg });
          updated++;
          continue;
        } catch {
          /* fall through */
        }
      }
    }
    if (bo.status !== row.status || bo.filledQty !== row.filled_qty || bo.legs.length) {
      upsertBrokerOrder(mode, bo, { purpose: row.purpose, tradeId: row.trade_id, parentId: row.parent_broker_order_id, leg: row.leg });
      updated++;
    }
  }

  /* ---- Trade state machine driven by order fills ---- */
  const positions = await ctx.broker.getPositions();
  const posBySym = new Map(positions.map((p) => [p.symbol, p]));
  const orderRows = (tradeId: string) => db.prepare('SELECT * FROM orders WHERE mode = ? AND trade_id = ?').all(mode, tradeId) as OrderRow[];

  for (const t of tradesByStatus(mode, ['pending', 'open', 'closing'])) {
    const rows = orderRows(t.id);
    const entry = rows.find((r) => r.purpose === 'entry');
    if (t.status === 'pending') {
      if (!entry) continue;
      if (entry.filled_qty > 0 && (entry.status === 'filled' || !OPEN_LIKE(entry.status) || entry.status === 'partially_filled')) {
        updateTrade(mode, t.id, { status: 'open', qty: entry.filled_qty, entry_price: entry.filled_avg_price, entry_at: entry.filled_at ?? now() });
        post(mode, cycleId, 'execution', 'observation', `${t.symbol}: entry filled ${entry.filled_qty} @ $${entry.filled_avg_price?.toFixed(2)}`, { tradeId: t.id }, { symbol: t.symbol });
        audit(mode, 'execution', 'trade_opened', { tradeId: t.id, qty: entry.filled_qty, price: entry.filled_avg_price });
        updated++;
      } else if (!OPEN_LIKE(entry.status)) {
        updateTrade(mode, t.id, { status: 'cancelled', exit_reason: `entry ${entry.status}${entry.error ? `: ${entry.error}` : ''}` });
        updated++;
      }
      continue;
    }
    // open / closing: sum filled sells attributed to this trade
    const sells = rows.filter((r) => r.side === 'sell' && r.filled_qty > 0);
    const soldQty = sells.reduce((a, r) => a + r.filled_qty, 0);
    if (soldQty >= t.qty - 1e-9 && sells.length) {
      const exitPx = sells.reduce((a, r) => a + r.filled_qty * (r.filled_avg_price ?? 0), 0) / soldQty;
      const lastFill = sells.map((r) => r.filled_at ?? r.updated_at).sort().at(-1) ?? now();
      const leg = sells.find((r) => r.leg)?.leg;
      const reason = t.exit_reason ?? (leg === 'stop_loss' ? 'stop loss hit' : leg === 'take_profit' ? 'take profit hit' : 'exit filled');
      const pl = t.entry_price !== null ? (exitPx - t.entry_price) * t.qty : null;
      updateTrade(mode, t.id, {
        status: 'closed',
        exit_price: exitPx,
        exit_at: lastFill,
        exit_reason: reason,
        realized_pl: pl,
        realized_plpc: pl !== null && t.entry_price ? (exitPx / t.entry_price - 1) : null,
      });
      post(mode, cycleId, 'execution', 'observation', `${t.symbol}: position closed @ $${exitPx.toFixed(2)} (${reason}); realized P&L ${pl === null ? 'n/a' : `$${pl.toFixed(2)}`}`, { tradeId: t.id }, { symbol: t.symbol });
      audit(mode, 'execution', 'trade_closed', { tradeId: t.id, exitPx, pl, reason });
      updated++;
      continue;
    }
    const anyOpenSell = rows.some((r) => r.side === 'sell' && OPEN_LIKE(r.status));
    if (!posBySym.has(t.symbol) && !anyOpenSell) {
      updateTrade(mode, t.id, { status: 'closed', exit_reason: 'Position no longer at broker (closed outside the app?) — exit price unavailable', exit_at: now() });
      discrepancies.push(`${t.symbol}: trade ${t.id} open locally but no broker position; marked closed with unknown exit price`);
      updated++;
    }
  }

  const managed = new Set(tradesByStatus(mode, ['pending', 'open', 'closing']).map((t) => t.symbol));
  for (const p of positions) if (!managed.has(p.symbol)) discrepancies.push(`${p.symbol}: broker position (${p.qty} sh) not opened by the app — monitored but not auto-managed`);

  if (discrepancies.length) post(mode, cycleId, 'execution', 'warning', `Reconciliation: ${discrepancies.length} discrepancy(ies). ${discrepancies.slice(0, 3).join(' | ')}`, { discrepancies });
  return { updated, discrepancies, positions };
}

import type { Mode } from '../config.js';
import { getDb, parseJson } from '../db.js';
import { askJson, type AiBudget } from '../ai/openai.js';
import type { Position } from '../broker/types.js';
import type { ModeContext } from '../engine/context.js';
import { evaluateOrder, type RiskState } from '../engine/riskEngine.js';
import { trailingStop } from '../engine/backtester.js';
import { latestExitSignal, TEMPLATES } from '../engine/strategies.js';
import { PARTNER } from './universe.js';
import { completedBars } from './scout.js';
import { getLimits } from '../engine/state.js';
import { tradesByStatus, updateTrade, type TradeRow } from '../engine/trades.js';
import { post } from './bus.js';
import { cancelSellOrdersFor, OPEN_LIKE, submitTracked, upsertBrokerOrder, type OrderRow } from './execution.js';
import { logRisk } from './riskAgent.js';

export function businessDaysSince(iso: string, to = new Date()): number {
  const d = new Date(iso);
  let n = 0;
  const cur = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const end = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()));
  while (cur < end) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const wd = cur.getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/** Close a trade: cancel its protective orders, then sell the held quantity at market. */
export async function exitTrade(ctx: ModeContext, cycleId: string | null, t: TradeRow, reason: string, riskState: RiskState, purpose: 'exit' | 'liquidation' = 'exit') {
  const mode = ctx.mode;
  const pending = (getDb().prepare("SELECT * FROM orders WHERE mode = ? AND trade_id = ? AND purpose IN ('exit','liquidation')").all(mode, t.id) as OrderRow[]).filter((r) => OPEN_LIKE(r.status));
  if (pending.length) {
    post(mode, cycleId, 'portfolio', 'observation', `${t.symbol}: exit already in progress (${pending[0].status})`, {}, { symbol: t.symbol });
    return { ok: false, error: 'exit already pending' };
  }
  const pos = riskState.positions.find((p) => p.symbol === t.symbol);
  if (!pos) return { ok: false, error: 'no broker position' };
  const qty = Math.min(t.qty, pos.qty);
  const decision = evaluateOrder({ mode, symbol: t.symbol, side: 'sell', qty, price: pos.currentPrice, purpose }, riskState, getLimits(mode));
  logRisk(mode, cycleId, t.symbol, decision, 'exit');
  if (!decision.approved) return { ok: false, error: decision.violations.join('; ') };
  const cleared = await cancelSellOrdersFor(ctx, t.symbol);
  if (!cleared) {
    post(mode, cycleId, 'portfolio', 'warning', `${t.symbol}: could not clear protective orders before exit; will retry next cycle`, {}, { symbol: t.symbol });
    return { ok: false, error: 'protective orders not cancelled yet' };
  }
  const prior = (getDb().prepare("SELECT COUNT(*) n FROM orders WHERE mode = ? AND trade_id = ? AND purpose IN ('exit','liquidation')").get(mode, t.id) as { n: number }).n;
  updateTrade(mode, t.id, { status: 'closing', exit_reason: reason });
  const r = await submitTracked(ctx, cycleId, { symbol: t.symbol, side: 'sell', qty, type: 'market', timeInForce: 'day' }, { purpose, tradeId: t.id, key: `${t.id}:exit:${prior}` });
  if (r.status === 'rejected') updateTrade(mode, t.id, { status: 'open', exit_reason: null });
  post(mode, cycleId, 'portfolio', 'decision', `Exit ${t.symbol} (${qty} sh): ${reason} → ${r.status}`, { tradeId: t.id }, { symbol: t.symbol });
  return { ok: r.status === 'submitted', error: r.status === 'rejected' ? r.error : null };
}

function isIntradayStrategy(mode: Mode, id: string) {
  const r = getDb().prepare('SELECT template FROM strategies WHERE id = ? AND mode = ?').get(id, mode) as { template: string } | undefined;
  return Boolean(r && TEMPLATES[r.template]?.intraday);
}

/** Portfolio Manager: re-evaluates every open position each monitoring cycle. */
export async function reviewPositions(ctx: ModeContext, cycleId: string, riskState: RiskState, opts: { aiReview: boolean; budget: AiBudget; marketOpen: boolean }) {
  const mode = ctx.mode;
  const open = tradesByStatus(mode, ['open']);
  if (!open.length) return { reviewed: 0, exits: 0 };
  const brokerOpen = (await ctx.broker.getOrders('open')).flatMap((o) => [o, ...o.legs]).filter((o) => OPEN_LIKE(o.status));
  let exits = 0;
  for (const t of open) {
    const pos: Position | undefined = riskState.positions.find((p) => p.symbol === t.symbol);
    if (!pos || t.entry_price === null) continue;
    const held = t.entry_at ? businessDaysSince(t.entry_at) : 0;
    const R = t.initial_stop !== null ? t.entry_price - t.initial_stop : null;
    const sells = brokerOpen.filter((o) => o.symbol === t.symbol && o.side === 'sell');
    const stopOrder = sells.find((o) => o.type === 'stop' || o.type === 'stop_limit');

    if (!opts.marketOpen) continue; // exits and stop changes only while the market is open

    if (t.max_hold_days && held >= t.max_hold_days) {
      const r = await exitTrade(ctx, cycleId, t, `time stop: held ${held} trading days (max ${t.max_hold_days})`, riskState);
      if (r.ok) exits++;
      continue;
    }
    if (!stopOrder) {
      if (t.stop_price !== null && pos.currentPrice > t.stop_price) {
        const prior = (getDb().prepare("SELECT COUNT(*) n FROM orders WHERE mode = ? AND trade_id = ? AND purpose = 'protective_stop'").get(mode, t.id) as { n: number }).n;
        // Other sell orders (e.g. a take-profit) reserve the shares, and Alpaca rejects a new stop
        // with "insufficient qty". Protection comes first: cancel them, then place the stop.
        if (sells.length) {
          post(mode, cycleId, 'portfolio', 'warning', `${t.symbol}: no stop-loss at broker, but ${sells.length} other sell order(s) are holding the shares. Cancelling them so a stop-loss can be placed.`, { sells: sells.map((o) => ({ id: o.id, type: o.type, status: o.status })) }, { symbol: t.symbol });
          if (!(await cancelSellOrdersFor(ctx, t.symbol))) {
            post(mode, cycleId, 'portfolio', 'error', `${t.symbol}: could not clear the other sell orders; will retry next cycle`, {}, { symbol: t.symbol });
            continue;
          }
        }
        post(mode, cycleId, 'portfolio', 'warning', `${t.symbol}: no protective stop found at broker; placing a stop-loss order at $${t.stop_price.toFixed(2)}`, {}, { symbol: t.symbol });
        await submitTracked(ctx, cycleId, { symbol: t.symbol, side: 'sell', qty: Math.min(t.qty, pos.qty), type: 'stop', stopPrice: round2(t.stop_price), timeInForce: 'gtc' }, { purpose: 'protective_stop', tradeId: t.id, key: `${t.id}:stop:${prior}` });
      } else {
        const r = await exitTrade(ctx, cycleId, t, 'price at/below stop and no protective order at broker', riskState);
        if (r.ok) exits++;
      }
      continue;
    }
    // Intraday strategies (Silver Bullet) manage their own exits: bracket target/stop and the
    // 15:55 close. No daily time stop, trailing stop or AI exit review here; the protective-stop
    // check above still applies.
    if (t.strategy_id && isIntradayStrategy(mode, t.strategy_id)) continue;
    // Strategy's own exit rule (e.g. pairs: the gap to the partner stock has closed).
    if (t.strategy_id) {
      const strat = getDb().prepare('SELECT template, params FROM strategies WHERE id = ? AND mode = ?').get(t.strategy_id, mode) as { template: string; params: string } | undefined;
      const tpl = strat ? TEMPLATES[strat.template] : undefined;
      if (strat && tpl?.exitSignals) {
        try {
          const partner = tpl.needsPeer ? PARTNER[t.symbol] : undefined;
          const raw = await ctx.data.getDailyBars(partner ? [t.symbol, partner] : [t.symbol], new Date(Date.now() - 400 * 86_400_000));
          const fire = latestExitSignal(strat.template, parseJson(strat.params, {}), completedBars(raw[t.symbol] ?? []), partner ? completedBars(raw[partner] ?? []) : undefined);
          if (fire) {
            const r = await exitTrade(ctx, cycleId, t, `strategy exit rule: ${tpl.needsPeer ? `gap to ${partner} has closed` : 'exit condition met'}`, riskState);
            if (r.ok) exits++;
            continue;
          }
        } catch (e) {
          post(mode, cycleId, 'portfolio', 'warning', `${t.symbol}: could not check the strategy exit rule (${(e as Error).message}); stop and target stay in place`, {}, { symbol: t.symbol });
        }
      }
    }
    // Trailing stop (same rule the backtester simulates): once the trade is up 1R, the stop
    // follows the highest price seen at a distance of 1R. First step = breakeven. Stops only move UP.
    const highWater = Math.max(t.high_water ?? t.entry_price, pos.currentPrice);
    if (highWater !== t.high_water) updateTrade(mode, t.id, { high_water: highWater });
    if (R && R > 0 && highWater >= t.entry_price + R && stopOrder.stopPrice !== null) {
      const newStop = round2(trailingStop(highWater, R));
      // Ignore tiny moves (<0.25%) so we don't spam the broker with replacements.
      if (newStop > stopOrder.stopPrice * 1.0025 && newStop < pos.currentPrice) {
        try {
          const rep = await ctx.broker.replaceStop(stopOrder.id, newStop);
          upsertBrokerOrder(mode, rep, { purpose: 'bracket_leg', tradeId: t.id, leg: 'stop_loss' });
          updateTrade(mode, t.id, { stop_price: newStop });
          const locked = (newStop - t.entry_price) * t.qty;
          post(mode, cycleId, 'portfolio', 'action',
            `${t.symbol}: trailing stop raised $${stopOrder.stopPrice.toFixed(2)} -> $${newStop.toFixed(2)} (${locked >= 0 ? `locks in at least $${locked.toFixed(2)} profit` : `limits loss to $${(-locked).toFixed(2)}`})`,
            { highWater, R }, { symbol: t.symbol });
        } catch (e) {
          post(mode, cycleId, 'portfolio', 'error', `${t.symbol}: failed to raise stop: ${(e as Error).message}`, {}, { symbol: t.symbol });
        }
      }
    }
    if (opts.aiReview) {
      let news: { headline: string; createdAt: string }[] = [];
      try {
        news = (await ctx.data.getNews([t.symbol], 6)).map((n) => ({ headline: n.headline, createdAt: n.createdAt }));
      } catch {
        /* news optional */
      }
      const ai = await askJson<{ action: 'hold' | 'exit'; confidence: number; reason: string }>(
        'You are the Portfolio Manager reviewing an open long swing position that already has a broker-side stop and target. Recommend "exit" only for a clear, material reason found in the data (e.g. thesis-breaking news). Output {"action":"hold"|"exit","confidence":0..1,"reason":string}.',
        JSON.stringify({ symbol: t.symbol, entry: t.entry_price, current: pos.currentPrice, unrealizedPct: pos.unrealizedPlpc * 100, stop: t.stop_price, target: t.target_price, daysHeld: held, originalReasoning: t.reasoning, recentNews: news }),
        opts.budget,
      );
      if (ai.ok && ai.data) {
        const conf = Number(ai.data.confidence) || 0;
        post(mode, cycleId, 'portfolio', 'observation', `${t.symbol}: review → ${ai.data.action} (${(conf * 100).toFixed(0)}%): ${ai.data.reason}`, ai.data, { symbol: t.symbol, aiUsed: true });
        if (ai.data.action === 'exit' && conf >= 0.75) {
          const r = await exitTrade(ctx, cycleId, t, `portfolio review: ${String(ai.data.reason).slice(0, 200)}`, riskState);
          if (r.ok) exits++;
        }
      }
    }
  }
  return { reviewed: open.length, exits };
}

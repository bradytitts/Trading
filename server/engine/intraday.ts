import type { Mode } from '../config.js';
import { getDb } from '../db.js';
import { post } from '../agents/bus.js';
import { submitTracked, OPEN_LIKE, type OrderRow } from '../agents/execution.js';
import { exitTrade } from '../agents/portfolio.js';
import { logRisk } from '../agents/riskAgent.js';
import { loadStrategies, type StrategyRow } from '../agents/strategy.js';
import { getContext, type ModeContext } from './context.js';
import { evaluateOrder, sizePosition } from './riskEngine.js';
import { getLimits } from './state.js';
import { createTrade, updateTrade, type TradeRow } from './trades.js';
import { aggregate, findSetup, nyTime, SB_SYMBOLS, SB_WINDOW, toDays, type SbParams } from './silverBullet.js';
import { buildRiskState } from './orchestrator.js';

/**
 * Live loop for deployed Silver Bullet strategies. Called every minute while the market is open.
 *  10:00–11:00 NY: look for the setup on bars completed so far; place a limit buy with a
 *                  bracket (stop + target) through the normal risk engine.
 *  11:00:          cancel any entry that hasn't filled.
 *  15:55:          close any Silver Bullet position (never held overnight).
 * Only positions this strategy opened are touched.
 */

const running = new Set<Mode>();
const notedToday = new Map<string, string>(); // one log line per symbol/strategy/day for "blocked" notices

export const silverStrategies = (mode: Mode) => loadStrategies(mode, 'deployed').filter((s) => s.template === 'silver_bullet');

function todaysTrades(mode: Mode, ids: string[], today: string): TradeRow[] {
  if (!ids.length) return [];
  const rows = getDb().prepare(`SELECT * FROM trades WHERE mode = ? AND strategy_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at`).all(mode, ...ids) as TradeRow[];
  return rows.filter((t) => nyTime(t.created_at).date === today);
}

export async function silverBulletTick(mode: Mode, nowMs = Date.now(), allowEntries = true): Promise<string> {
  if (running.has(mode)) return 'busy';
  const strategies = silverStrategies(mode);
  if (!strategies.length) return 'no silver bullet strategy deployed';
  const ctx = getContext(mode);
  if (!ctx) return 'no context';
  running.add(mode);
  try {
    const { date: today, minute } = nyTime(new Date(nowMs).toISOString());
    const ids = strategies.map((s) => s.id);
    const trades = todaysTrades(mode, ids, today);
    const allOpen = (getDb().prepare(`SELECT * FROM trades WHERE mode = ? AND status IN ('pending','open') AND strategy_id IN (${ids.map(() => '?').join(',')})`).all(mode, ...ids) as TradeRow[]);
    if (minute >= SB_WINDOW.flatten) return await flatten(ctx, allOpen);
    if (minute >= SB_WINDOW.end) return await cancelUnfilled(ctx, allOpen.filter((t) => t.status === 'pending'), 'not filled by 11:00');
    if (minute < SB_WINDOW.start) return 'before 10:00';
    if (!allowEntries) return 'autopilot off: no new entries';
    return await seek(ctx, strategies, trades, today, minute, nowMs);
  } finally {
    running.delete(mode);
  }
}

async function seek(ctx: ModeContext, strategies: StrategyRow[], trades: TradeRow[], today: string, minute: number, nowMs: number) {
  const mode = ctx.mode;
  const tradedSyms = new Set(trades.map((t) => t.symbol));
  const todo = SB_SYMBOLS.filter((s) => !tradedSyms.has(s));
  if (!todo.length) return 'already traded both symbols today';
  // Only bars that have fully completed.
  const raw = await ctx.data.getIntradayBars(todo, '1Min', new Date(nowMs - 150 * 60_000), new Date(nowMs), 'realtime');
  let placed = 0;
  for (const sym of todo) {
    const bars = (raw[sym] ?? []).filter((b) => Date.parse(b.t) + 60_000 <= nowMs);
    const day = toDays(bars).find((d) => d.date === today);
    if (!day) continue;
    for (const strat of strategies) {
      const p = strat.params as unknown as SbParams;
      const agg = aggregate(day, p.timeframe);
      let upto = 0;
      while (upto < agg.m.length && agg.m[upto] + p.timeframe <= minute) upto++;
      const s = findSetup(agg, p.timeframe, p, upto);
      if (!s) continue;
      // Stale if, since it armed, price already reached the entry or the target: don't chase.
      let stale = false;
      for (let i = 0; i < day.m.length; i++) if (day.m[i] >= s.armedMinute && (day.l[i] <= s.entry || day.h[i] >= s.target)) stale = true;
      if (stale) continue;
      const key = `${mode}:${strat.id}:${sym}:${today}`;
      const note = (msg: string) => {
        if (notedToday.get(key) === msg) return;
        notedToday.set(key, msg);
        post(mode, null, 'risk', 'rejection', `${sym} Silver Bullet setup blocked: ${msg}`, { setup: s }, { symbol: sym });
      };
      const account = await ctx.broker.getAccount();
      const positions = await ctx.broker.getPositions();
      const riskState = await buildRiskState(ctx, account, positions);
      if (riskState.positions.some((x) => x.symbol === sym) || riskState.openOrderSymbols.includes(sym)) {
        note('already holding or ordering this symbol (another strategy)');
        continue;
      }
      const limits = getLimits(mode);
      const exposure = riskState.positions.reduce((a, x) => a + Math.abs(x.marketValue), 0) + riskState.openBuyOrderNotional;
      const size = sizePosition({ equity: account.equity, cash: account.cash - riskState.openBuyOrderNotional, currentExposure: exposure, price: s.entry, stop: s.stop, confidenceScale: 1 }, limits);
      if (size.qty < 1) {
        note(`position size below 1 share (${size.reason})`);
        continue;
      }
      // Liquidity check uses real daily volume.
      const daily = (await ctx.data.getDailyBars([sym], new Date(nowMs - 45 * 86_400_000)))[sym] ?? [];
      const last20 = daily.slice(-21, -1);
      const adv = last20.length ? last20.reduce((a, b) => a + b.c * b.v, 0) / last20.length : null;
      const asset = await ctx.broker.getAsset(sym);
      const decision = evaluateOrder({
        mode, symbol: sym, side: 'buy', qty: size.qty, price: s.entry, stopPrice: s.stop, assetClass: asset?.class,
        tradable: asset ? asset.tradable && asset.status === 'active' : false, avgDollarVolume: adv, purpose: 'entry',
      }, riskState, limits);
      logRisk(mode, null, sym, decision, 'entry');
      if (!decision.approved) {
        note(decision.violations.join('; '));
        continue;
      }
      const reasoning = [
        `Strategy: ${strat.name} (silver_bullet, ${p.timeframe}-minute chart)`,
        `Sweep low $${s.sweepLow.toFixed(2)}; fair value gap armed at ${Math.floor(s.armedMinute / 60)}:${String(s.armedMinute % 60).padStart(2, '0')} New York`,
        `Limit buy at the gap $${s.entry}, stop $${s.stop} (below the sweep low), target $${s.target} (morning high)`,
        `Sizing: ${size.reason}. Cancelled if not filled by 11:00; closed by 15:55 at the latest.`,
      ].join('\n');
      const tradeId = createTrade({ mode, symbol: sym, strategyId: strat.id, qty: size.qty, plannedEntry: s.entry, stop: s.stop, target: s.target, maxHoldDays: 1, reasoning, researchId: null, cycleId: null });
      const res = await submitTracked(ctx, null, { symbol: sym, side: 'buy', qty: size.qty, type: 'limit', limitPrice: s.entry, timeInForce: 'day', bracket: { stopLoss: s.stop, takeProfit: s.target } }, { purpose: 'entry', tradeId, key: `${tradeId}:entry` });
      if (res.status === 'rejected') {
        updateTrade(mode, tradeId, { status: 'cancelled', exit_reason: `entry rejected: ${res.error}` });
        continue;
      }
      post(mode, null, 'execution', 'decision', `${sym} Silver Bullet: limit buy ${size.qty} @ $${s.entry}, stop $${s.stop}, target $${s.target}`, { setup: s, size }, { symbol: sym });
      placed++;
      break; // one trade per symbol per day
    }
  }
  return `${placed} Silver Bullet order(s) placed`;
}

async function cancelUnfilled(ctx: ModeContext, pending: TradeRow[], why: string) {
  let n = 0;
  for (const t of pending) {
    const orders = (getDb().prepare("SELECT * FROM orders WHERE mode = ? AND trade_id = ? AND purpose = 'entry'").all(ctx.mode, t.id) as OrderRow[]).filter((o) => OPEN_LIKE(o.status) && o.broker_order_id);
    for (const o of orders) {
      try {
        await ctx.broker.cancelOrder(o.broker_order_id!);
        n++;
        post(ctx.mode, null, 'execution', 'decision', `${t.symbol} Silver Bullet entry cancelled: ${why}`, { tradeId: t.id }, { symbol: t.symbol });
      } catch (e) {
        post(ctx.mode, null, 'execution', 'warning', `${t.symbol}: could not cancel Silver Bullet entry (${(e as Error).message}); will retry`, {}, { symbol: t.symbol });
      }
    }
  }
  return `${n} unfilled entr(ies) cancelled`;
}

async function flatten(ctx: ModeContext, trades: TradeRow[]) {
  await cancelUnfilled(ctx, trades.filter((t) => t.status === 'pending'), 'end of day');
  const open = trades.filter((t) => t.status === 'open');
  if (!open.length) return 'nothing to close';
  const account = await ctx.broker.getAccount();
  const riskState = await buildRiskState(ctx, account, await ctx.broker.getPositions());
  let n = 0;
  for (const t of open) {
    const r = await exitTrade(ctx, null, t, 'Silver Bullet: closed before the market closes (never held overnight)', riskState);
    if (r.ok) n++;
  }
  return `${n} Silver Bullet position(s) closed for the day`;
}

/** For the Strategies page: today's Silver Bullet status. */
export function silverStatus(mode: Mode) {
  const s = silverStrategies(mode);
  const today = nyTime(new Date().toISOString()).date;
  return { deployed: s.map((x) => ({ id: x.id, name: x.name, params: x.params })), today: todaysTrades(mode, s.map((x) => x.id), today).map((t) => ({ symbol: t.symbol, status: t.status, entry: t.entry_price, stop: t.stop_price, target: t.target_price, exitReason: t.exit_reason })), window: '10:00–11:00 New York' };
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config.js';
import { AlpacaBroker } from '../broker/alpaca.js';
import { setContextFactory, getContext } from '../engine/context.js';
import { submitTracked } from '../agents/execution.js';
import { reviewPositions } from '../agents/portfolio.js';
import { buildRiskState } from '../engine/orchestrator.js';
import { createTrade } from '../engine/trades.js';
import { reconcile } from '../engine/reconcile.js';
import { AiBudget } from '../ai/openai.js';
import { MockBroker, MockData } from './mockBroker.js';
import { freshDb } from './setup.js';

const alpacaOrder = (o: Record<string, unknown>) => ({ client_order_id: 'x', symbol: 'AMZN', qty: '2', filled_qty: '0', filled_avg_price: null, order_class: 'bracket', limit_price: null, stop_price: null, legs: null, ...o });

describe('open orders after a bracket entry fills (Alpaca)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('finds the stop-loss leg even when Alpaca leaves it out of the nested list', async () => {
    config.alpaca.paper.keyId = 'PKTEST';
    config.alpaca.paper.secret = 's';
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      // Parent bracket is filled -> not "open" -> nested list is empty; the flat list has the legs.
      const body = url.includes('nested=true') ? [] : [
        alpacaOrder({ id: 'tp1', side: 'sell', type: 'limit', status: 'new', limit_price: '250' }),
        alpacaOrder({ id: 'sl1', side: 'sell', type: 'stop', status: 'held', stop_price: '200' }),
      ];
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const orders = await new AlpacaBroker('paper').getOrders('open');
    expect(calls.length).toBe(2);
    expect(orders.find((o) => o.type === 'stop')?.id).toBe('sl1');
  });

  it('does not list a leg twice when it appears in both lists', async () => {
    config.alpaca.paper.keyId = 'PKTEST';
    config.alpaca.paper.secret = 's';
    const sl = alpacaOrder({ id: 'sl1', side: 'sell', type: 'stop', status: 'held', stop_price: '200' });
    vi.stubGlobal('fetch', async (url: string) => new Response(JSON.stringify(url.includes('nested=true')
      ? [alpacaOrder({ id: 'p1', side: 'buy', type: 'market', status: 'partially_filled', legs: [sl] })]
      : [alpacaOrder({ id: 'p1', side: 'buy', type: 'market', status: 'partially_filled' }), sl]), { status: 200 }));
    const orders = await new AlpacaBroker('paper').getOrders('open');
    expect(orders.flatMap((o) => [o, ...o.legs]).filter((o) => o.id === 'sl1').length).toBe(1);
  });
});

describe('missing stop-loss while a take-profit holds the shares', () => {
  beforeEach(() => freshDb());

  it('cancels the other sell order and places the stop instead of failing every cycle', async () => {
    const b = new MockBroker('paper');
    setContextFactory((m) => ({ mode: m, broker: b, data: new MockData({}) }));
    const ctx = getContext('paper')!;
    const tradeId = createTrade({ mode: 'paper', symbol: 'AMZN', strategyId: null, qty: 2, plannedEntry: 220, stop: 200, target: 260, maxHoldDays: 30, reasoning: 't', researchId: null, cycleId: null });
    const r = await submitTracked(ctx, null, { symbol: 'AMZN', side: 'buy', qty: 2, type: 'market', timeInForce: 'gtc', bracket: { stopLoss: 200, takeProfit: 260 } }, { purpose: 'entry', tradeId, key: tradeId });
    if (r.status !== 'submitted') throw new Error('not submitted');
    b.fillEntry(r.order.id, 220);
    await reconcile(ctx, null);
    // The stop leg is gone; the take-profit still reserves both shares.
    b.orders[0].legs = b.orders[0].legs.filter((l) => l.type !== 'stop');
    b.positions[0].currentPrice = 225;
    const before = b.submitCalls.length;
    await reviewPositions(ctx, 'c', await buildRiskState(ctx, b.account, b.positions), { aiReview: false, budget: new AiBudget(0), marketOpen: true });
    const placed = b.submitCalls.slice(before);
    expect(placed.length).toBe(1);
    expect(placed[0]).toMatchObject({ symbol: 'AMZN', side: 'sell', type: 'stop', stopPrice: 200, qty: 2 });
    const open = (await b.getOrders('open')).flatMap((o) => [o, ...o.legs]).filter((o) => !['filled', 'canceled'].includes(o.status) && o.side === 'sell');
    expect(open.map((o) => o.type)).toEqual(['stop']);
    // Next cycle: the stop is there, nothing more is submitted.
    await reviewPositions(ctx, 'c', await buildRiskState(ctx, b.account, b.positions), { aiReview: false, budget: new AiBudget(0), marketOpen: true });
    expect(b.submitCalls.length).toBe(before + 1);
  });
});

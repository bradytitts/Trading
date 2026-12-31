import type { Mode } from '../config.js';
import type { Account, Activity, Asset, Bar, Broker, BrokerOrder, Clock, MarketData, NewsItem, OrderRequest, PortfolioHistory, Position, Snapshot } from '../broker/types.js';
import { BrokerError } from '../broker/types.js';

let seq = 0;

/** In-memory broker simulating Alpaca semantics relevant to the engine (brackets, OCO legs, unique client ids). */
export class MockBroker implements Broker {
  account: Account;
  positions: Position[] = [];
  orders: BrokerOrder[] = [];
  submitCalls: OrderRequest[] = [];
  failNextSubmitAfterAccept = false; // simulates network drop after broker accepted the order
  rejectNextSubmit: string | null = null;
  clockOpen = true;

  constructor(public readonly mode: Mode, equity = 10_000) {
    this.account = {
      accountNumber: mode === 'paper' ? 'PA12345' : 'LIVE999',
      status: 'ACTIVE', currency: 'USD', cash: equity, buyingPower: equity, equity, lastEquity: equity, longMarketValue: 0, shortMarketValue: 0,
      multiplier: 1, tradingBlocked: false, accountBlocked: false, patternDayTrader: false, daytradeCount: 0,
    };
  }

  private mk(r: Partial<BrokerOrder> & { symbol: string; side: 'buy' | 'sell'; qty: number; type: string; clientOrderId: string }): BrokerOrder {
    return { id: `ord_${++seq}`, filledQty: 0, filledAvgPrice: null, orderClass: 'simple', status: 'accepted', limitPrice: null, stopPrice: null, submittedAt: new Date().toISOString(), filledAt: null, updatedAt: new Date().toISOString(), legs: [], raw: {}, ...r };
  }

  async getAccount() { return { ...this.account }; }
  async getPositions() { return this.positions.map((p) => ({ ...p })); }
  async getOrders(status: 'open' | 'all') {
    const open = (o: BrokerOrder) => !['filled', 'canceled', 'expired', 'rejected', 'replaced'].includes(o.status);
    return this.orders.filter((o) => status === 'all' || open(o) || o.legs.some(open)).map((o) => structuredClone(o));
  }
  private all(): BrokerOrder[] { return this.orders.flatMap((o) => [o, ...o.legs]); }
  async getOrder(id: string) {
    const o = this.all().find((x) => x.id === id);
    if (!o) throw new BrokerError('not found', 404, false);
    return structuredClone(o);
  }
  async getOrderByClientId(cid: string) { const o = this.all().find((x) => x.clientOrderId === cid); return o ? structuredClone(o) : null; }
  async submitOrder(r: OrderRequest) {
    this.submitCalls.push(r);
    if (this.rejectNextSubmit) { const m = this.rejectNextSubmit; this.rejectNextSubmit = null; throw new BrokerError(m, 422, false); }
    if (this.all().some((o) => o.clientOrderId === r.clientOrderId)) throw new BrokerError('client_order_id must be unique', 422, false);
    if (r.side === 'sell') {
      // Like Alpaca: open sell orders reserve shares.
      const live = (o: BrokerOrder) => !['filled', 'canceled', 'expired', 'rejected', 'replaced'].includes(o.status);
      const held = this.all().filter((o) => o.symbol === r.symbol && o.side === 'sell' && live(o)).reduce((s, o) => s + o.qty, 0);
      const have = this.positions.find((p) => p.symbol === r.symbol)?.qty ?? 0;
      if (held + r.qty > have) throw new BrokerError(`insufficient qty available for order (requested: ${r.qty}, available: ${Math.max(0, have - held)})`, 403, false);
    }
    const o = this.mk({ symbol: r.symbol, side: r.side, qty: r.qty, type: r.type, clientOrderId: r.clientOrderId, stopPrice: r.stopPrice ?? null, limitPrice: r.limitPrice ?? null, orderClass: r.bracket ? 'bracket' : 'simple' });
    if (r.bracket) {
      o.legs = [
        this.mk({ symbol: r.symbol, side: 'sell', qty: r.qty, type: 'limit', clientOrderId: `${r.clientOrderId}-tp`, limitPrice: r.bracket.takeProfit, status: 'held' }),
        this.mk({ symbol: r.symbol, side: 'sell', qty: r.qty, type: 'stop', clientOrderId: `${r.clientOrderId}-sl`, stopPrice: r.bracket.stopLoss, status: 'held' }),
      ];
    }
    this.orders.push(o);
    if (this.failNextSubmitAfterAccept) { this.failNextSubmitAfterAccept = false; throw new BrokerError('socket hang up', null, true); }
    return structuredClone(o);
  }
  async cancelOrder(id: string) {
    const o = this.all().find((x) => x.id === id);
    if (!o) return;
    if (o.status === 'filled') throw new BrokerError('order is already filled', 422, false);
    if (o.status !== 'canceled') o.status = 'canceled';
    // OCO: cancelling a leg cancels its sibling; cancelling a parent cancels legs
    const parent = this.orders.find((p) => p.legs.includes(o));
    if (parent) parent.legs.forEach((l) => { if (l.status !== 'filled') l.status = 'canceled'; });
    if (o.status === 'canceled') o.legs.forEach((l) => { if (l.status !== 'filled') l.status = 'canceled'; });
  }
  async replaceStop(id: string, stop: number) {
    const o = this.all().find((x) => x.id === id)!;
    o.stopPrice = stop;
    return structuredClone(o);
  }
  async getClock(): Promise<Clock> { return { isOpen: this.clockOpen, timestamp: new Date().toISOString(), nextOpen: '', nextClose: '' }; }
  async getAsset(symbol: string): Promise<Asset> { return { symbol, name: symbol, class: 'us_equity', exchange: 'NASDAQ', tradable: true, status: 'active', fractionable: true }; }
  async getActivities(): Promise<Activity[]> { return []; }
  async getPortfolioHistory(): Promise<PortfolioHistory | null> { return null; }

  /* ---- simulation helpers ---- */
  fillEntry(orderId: string, price: number) {
    const o = this.orders.find((x) => x.id === orderId)!;
    o.status = 'filled'; o.filledQty = o.qty; o.filledAvgPrice = price; o.filledAt = new Date().toISOString();
    o.legs.forEach((l) => (l.status = 'new'));
    this.positions.push({ symbol: o.symbol, qty: o.qty, side: 'long', avgEntryPrice: price, currentPrice: price, marketValue: price * o.qty, unrealizedPl: 0, unrealizedPlpc: 0, changeToday: 0, assetClass: 'us_equity' });
    this.account.cash -= price * o.qty;
    this.account.longMarketValue += price * o.qty;
  }
  fillLeg(parentId: string, leg: 'stop' | 'limit', price: number) {
    const p = this.orders.find((x) => x.id === parentId)!;
    const l = p.legs.find((x) => x.type === leg)!;
    l.status = 'filled'; l.filledQty = l.qty; l.filledAvgPrice = price; l.filledAt = new Date().toISOString();
    p.legs.filter((x) => x !== l).forEach((x) => (x.status = 'canceled'));
    const pos = this.positions.find((x) => x.symbol === p.symbol)!;
    this.positions = this.positions.filter((x) => x !== pos);
    this.account.cash += price * l.qty;
    this.account.longMarketValue -= pos.marketValue;
  }
}

/** Synthetic bars: steady uptrend then a sharp 2-day dip on the most recent bars (triggers trend_pullback). */
export function makeBars(n = 320, start = 50, end = 100, dip = true, noise = 0.004): Bar[] {
  const bars: Bar[] = [];
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 2);
  const dates: string[] = [];
  while (dates.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) dates.unshift(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 5)).toISOString());
    d.setUTCDate(d.getUTCDate() - 1);
  }
  let prev = start;
  for (let i = 0; i < n; i++) {
    let c = start * Math.pow(end / start, i / (n - 1)) * (1 + noise * Math.sin(i / 3) + noise * 0.7 * Math.sin(i * 1.7));
    if (dip && i >= n - 2) c = prev * 0.988;
    bars.push({ t: dates[i], o: prev, h: Math.max(prev, c) * 1.008, l: Math.min(prev, c) * 0.992, c, v: 2_000_000 });
    prev = c;
  }
  return bars;
}

export class MockData implements MarketData {
  realtimeFeed = 'iex';
  constructor(public bars: Record<string, Bar[]>) {}
  async getDailyBars(symbols: string[]) {
    return Object.fromEntries(symbols.filter((s) => this.bars[s]).map((s) => [s, this.bars[s]]));
  }
  async getSnapshots(symbols: string[]): Promise<Record<string, Snapshot>> {
    return Object.fromEntries(symbols.filter((s) => this.bars[s]).map((s) => [s, { symbol: s, price: this.bars[s].at(-1)!.c, priceTime: new Date().toISOString(), prevClose: null, dayVolume: null, feed: 'iex' }]));
  }
  intraday: Record<string, Bar[]> = {};
  async getIntradayBars(symbols: string[], _tf: string, start: Date, end: Date) {
    const out: Record<string, Bar[]> = {};
    for (const s of symbols) {
      const b = (this.intraday[s] ?? []).filter((x) => x.t >= start.toISOString() && x.t <= end.toISOString());
      if (b.length) out[s] = b;
    }
    return out;
  }
  async getNews(): Promise<NewsItem[]> { return []; }
  async getMostActive() { return []; }
}

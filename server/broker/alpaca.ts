import { config, type Mode } from '../config.js';
import { liveOrderGate } from '../engine/state.js';
import { httpJson } from './http.js';
import {
  BrokerError,
  type Account,
  type Activity,
  type Asset,
  type Bar,
  type Broker,
  type BrokerOrder,
  type Clock,
  type MarketData,
  type NewsItem,
  type OrderRequest,
  type PortfolioHistory,
  type Position,
  type Snapshot,
} from './types.js';

const num = (x: unknown): number => (x === null || x === undefined || x === '' ? 0 : Number(x));
const numOrNull = (x: unknown): number | null => (x === null || x === undefined || x === '' ? null : Number(x));

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapOrder(o: any): BrokerOrder {
  return {
    id: o.id,
    clientOrderId: o.client_order_id,
    symbol: o.symbol,
    side: o.side,
    qty: num(o.qty),
    filledQty: num(o.filled_qty),
    filledAvgPrice: numOrNull(o.filled_avg_price),
    type: o.type ?? o.order_type,
    orderClass: o.order_class || 'simple',
    status: o.status,
    limitPrice: numOrNull(o.limit_price),
    stopPrice: numOrNull(o.stop_price),
    submittedAt: o.submitted_at ?? null,
    filledAt: o.filled_at ?? null,
    updatedAt: o.updated_at ?? null,
    legs: Array.isArray(o.legs) ? o.legs.map(mapOrder) : [],
    raw: o,
  };
}

/**
 * Alpaca trading client permanently bound to ONE mode. The base URL and credentials
 * are chosen in the constructor from that mode only, so a paper client can never
 * touch the live account and vice versa.
 */
export class AlpacaBroker implements Broker {
  private readonly base: string;
  private readonly headers: Record<string, string>;
  private readonly service: string;

  constructor(public readonly mode: Mode) {
    const c = config.alpaca[mode];
    if (!c.keyId || !c.secret) throw new BrokerError(`Alpaca ${mode} credentials are not configured`, null, false);
    if (mode === 'paper' && !c.tradingUrl.includes('paper-api')) throw new Error('Paper broker must use the paper endpoint');
    if (mode === 'live' && c.tradingUrl.includes('paper')) throw new Error('Live broker must use the live endpoint');
    this.base = c.tradingUrl;
    this.headers = { 'APCA-API-KEY-ID': c.keyId, 'APCA-API-SECRET-KEY': c.secret };
    this.service = `alpaca-${mode}`;
  }

  private req<T>(path: string, opts: { method?: string; body?: unknown; retries?: number } = {}) {
    return httpJson<T>(this.base + path, { ...opts, headers: this.headers, service: this.service });
  }

  async getAccount(): Promise<Account> {
    const a = await this.req<any>('/v2/account');
    return {
      accountNumber: a.account_number,
      status: a.status,
      currency: a.currency,
      cash: num(a.cash),
      buyingPower: num(a.buying_power),
      equity: num(a.equity),
      lastEquity: num(a.last_equity),
      longMarketValue: num(a.long_market_value),
      shortMarketValue: num(a.short_market_value),
      multiplier: num(a.multiplier),
      tradingBlocked: Boolean(a.trading_blocked),
      accountBlocked: Boolean(a.account_blocked),
      patternDayTrader: Boolean(a.pattern_day_trader),
      daytradeCount: num(a.daytrade_count),
    };
  }

  async getPositions(): Promise<Position[]> {
    const ps = await this.req<any[]>('/v2/positions');
    return ps.map((p) => ({
      symbol: p.symbol,
      qty: num(p.qty),
      side: p.side,
      avgEntryPrice: num(p.avg_entry_price),
      currentPrice: num(p.current_price),
      marketValue: num(p.market_value),
      unrealizedPl: num(p.unrealized_pl),
      unrealizedPlpc: num(p.unrealized_plpc),
      changeToday: num(p.change_today),
      assetClass: p.asset_class,
    }));
  }

  async getOrders(status: 'open' | 'all', limit = 200): Promise<BrokerOrder[]> {
    const nested = (await this.req<any[]>(`/v2/orders?status=${status}&limit=${limit}&nested=true&direction=desc`)).map(mapOrder);
    if (status !== 'open') return nested;
    // Alpaca filters "open" on each order's own status. Once a bracket's entry has FILLED, the
    // parent is no longer open, so its still-open stop-loss / take-profit legs can be missing
    // from the nested list. Ask for the flat list too (every leg as its own order) and merge,
    // so protective stops are never mistaken for missing.
    const flat = (await this.req<any[]>(`/v2/orders?status=open&limit=${limit}&nested=false&direction=desc`)).map(mapOrder);
    const seen = new Set(nested.flatMap((o) => [o.id, ...o.legs.map((l) => l.id)]));
    return [...nested, ...flat.filter((o) => !seen.has(o.id))];
  }

  async getOrder(id: string): Promise<BrokerOrder> {
    return mapOrder(await this.req<any>(`/v2/orders/${encodeURIComponent(id)}?nested=true`));
  }

  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    try {
      return mapOrder(await this.req<any>(`/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`));
    } catch (e) {
      if (e instanceof BrokerError && e.status === 404) return null;
      throw e;
    }
  }

  async submitOrder(r: OrderRequest): Promise<BrokerOrder> {
    if (this.mode === 'live') {
      const gate = liveOrderGate();
      if (!gate.allowed) throw new BrokerError(`LIVE ORDER BLOCKED: ${gate.reasons.join('; ')}`, null, false);
    }
    if (!Number.isInteger(r.qty) || r.qty <= 0) throw new BrokerError('Order quantity must be a positive whole number', null, false);
    const body: Record<string, unknown> = {
      symbol: r.symbol,
      qty: String(r.qty),
      side: r.side,
      type: r.type,
      time_in_force: r.timeInForce,
      client_order_id: r.clientOrderId,
    };
    if (r.limitPrice) body.limit_price = r.limitPrice.toFixed(2);
    if (r.stopPrice) body.stop_price = r.stopPrice.toFixed(2);
    if (r.bracket) {
      body.order_class = 'bracket';
      body.take_profit = { limit_price: r.bracket.takeProfit.toFixed(2) };
      body.stop_loss = { stop_price: r.bracket.stopLoss.toFixed(2) };
    }
    return mapOrder(await this.req<any>('/v2/orders', { method: 'POST', body, retries: 0 }));
  }

  async cancelOrder(id: string): Promise<void> {
    try {
      await this.req(`/v2/orders/${encodeURIComponent(id)}`, { method: 'DELETE', retries: 2 });
    } catch (e) {
      // 422 = already filled/cancelled; treat as done.
      if (e instanceof BrokerError && (e.status === 422 || e.status === 404)) return;
      throw e;
    }
  }

  async replaceStop(id: string, stopPrice: number): Promise<BrokerOrder> {
    return mapOrder(await this.req<any>(`/v2/orders/${encodeURIComponent(id)}`, { method: 'PATCH', body: { stop_price: stopPrice.toFixed(2) } }));
  }

  async getClock(): Promise<Clock> {
    const c = await this.req<any>('/v2/clock');
    return { isOpen: Boolean(c.is_open), timestamp: c.timestamp, nextOpen: c.next_open, nextClose: c.next_close };
  }

  async getAsset(symbol: string): Promise<Asset | null> {
    try {
      const a = await this.req<any>(`/v2/assets/${encodeURIComponent(symbol)}`);
      return { symbol: a.symbol, name: a.name, class: a.class, exchange: a.exchange, tradable: Boolean(a.tradable), status: a.status, fractionable: Boolean(a.fractionable) };
    } catch (e) {
      if (e instanceof BrokerError && e.status === 404) return null;
      throw e;
    }
  }

  async getActivities(limit = 100): Promise<Activity[]> {
    const acts = await this.req<any[]>(`/v2/account/activities/FILL?page_size=${limit}&direction=desc`);
    return acts.map((a) => ({
      id: a.id,
      type: a.type ?? a.activity_type,
      symbol: a.symbol,
      side: a.side,
      qty: num(a.qty),
      price: num(a.price),
      time: a.transaction_time,
      orderId: a.order_id,
    }));
  }

  async getPortfolioHistory(period: string, timeframe: string): Promise<PortfolioHistory | null> {
    const h = await this.req<any>(`/v2/account/portfolio/history?period=${period}&timeframe=${timeframe}&extended_hours=false`);
    if (!h || !Array.isArray(h.timestamp)) return null;
    return {
      timestamps: h.timestamp.map((t: number) => new Date(t * 1000).toISOString()),
      equity: h.equity,
      profitLoss: h.profit_loss,
      baseValue: num(h.base_value),
    };
  }
}

/**
 * Market data comes from data.alpaca.markets. Market data is not account-specific,
 * but each mode uses its own credentials so modes never share a connection.
 */
export class AlpacaMarketData implements MarketData {
  private readonly headers: Record<string, string>;
  readonly realtimeFeed: string;
  private readonly service = 'alpaca-data';

  constructor(mode: Mode) {
    const c = config.alpaca[mode];
    if (!c.keyId || !c.secret) throw new BrokerError(`Alpaca ${mode} credentials are not configured`, null, false);
    this.headers = { 'APCA-API-KEY-ID': c.keyId, 'APCA-API-SECRET-KEY': c.secret };
    this.realtimeFeed = config.dataFeed;
  }

  private req<T>(path: string) {
    return httpJson<T>(config.alpaca.dataUrl + path, { headers: this.headers, service: this.service });
  }

  /**
   * Daily bars. The free plan allows SIP (all-exchange) history if the request ends
   * at least 15 minutes ago, so history is consolidated SIP data, delayed >= 15 min.
   */
  async getDailyBars(symbols: string[], start: Date, end?: Date, opts: { asof?: string } = {}): Promise<Record<string, Bar[]>> {
    const out: Record<string, Bar[]> = {};
    const endDate = end ?? new Date(Date.now() - 16 * 60_000);
    for (let i = 0; i < symbols.length; i += 50) {
      const chunk = symbols.slice(i, i + 50);
      let pageToken: string | undefined;
      do {
        const qs = new URLSearchParams({
          symbols: chunk.join(','),
          timeframe: '1Day',
          start: start.toISOString(),
          end: endDate.toISOString(),
          limit: '10000',
          adjustment: 'all',
          feed: 'sip',
        });
        if (pageToken) qs.set('page_token', pageToken);
        if (opts.asof) qs.set('asof', opts.asof);
        const res = await this.req<{ bars: Record<string, any[]> | null; next_page_token: string | null }>(`/v2/stocks/bars?${qs}`);
        for (const [sym, bars] of Object.entries(res.bars ?? {})) {
          (out[sym] ??= []).push(...bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })));
        }
        pageToken = res.next_page_token ?? undefined;
      } while (pageToken);
    }
    return out;
  }

  async getIntradayBars(symbols: string[], timeframe: '1Min' | '5Min', start: Date, end: Date, feed: 'sip' | 'realtime'): Promise<Record<string, Bar[]>> {
    const out: Record<string, Bar[]> = {};
    let pageToken: string | undefined;
    do {
      const qs = new URLSearchParams({
        symbols: symbols.join(','),
        timeframe,
        start: start.toISOString(),
        end: end.toISOString(),
        limit: '10000',
        adjustment: 'raw',
        feed: feed === 'sip' ? 'sip' : this.realtimeFeed,
      });
      if (pageToken) qs.set('page_token', pageToken);
      const res = await this.req<{ bars: Record<string, any[]> | null; next_page_token: string | null }>(`/v2/stocks/bars?${qs}`);
      for (const [sym, bars] of Object.entries(res.bars ?? {})) {
        (out[sym] ??= []).push(...bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })));
      }
      pageToken = res.next_page_token ?? undefined;
      if (pageToken) await new Promise((r) => setTimeout(r, 330)); // stay under the free plan's 200 requests/minute
    } while (pageToken);
    return out;
  }

  async getSnapshots(symbols: string[]): Promise<Record<string, Snapshot>> {
    const out: Record<string, Snapshot> = {};
    for (let i = 0; i < symbols.length; i += 100) {
      const chunk = symbols.slice(i, i + 100);
      const res = await this.req<Record<string, any>>(`/v2/stocks/snapshots?symbols=${chunk.join(',')}&feed=${this.realtimeFeed}`);
      for (const [sym, s] of Object.entries(res ?? {})) {
        if (!s) continue;
        out[sym] = {
          symbol: sym,
          price: s.latestTrade?.p ?? s.dailyBar?.c ?? null,
          priceTime: s.latestTrade?.t ?? null,
          prevClose: s.prevDailyBar?.c ?? null,
          dayVolume: s.dailyBar?.v ?? null,
          feed: this.realtimeFeed,
        };
      }
    }
    return out;
  }

  async getNews(symbols: string[], limit = 10): Promise<NewsItem[]> {
    const res = await this.req<{ news: any[] }>(`/v1beta1/news?symbols=${symbols.join(',')}&limit=${limit}&sort=desc`);
    return (res.news ?? []).map((n) => ({
      headline: n.headline,
      summary: n.summary ?? '',
      source: n.source,
      url: n.url,
      createdAt: n.created_at,
      symbols: n.symbols ?? [],
    }));
  }

  async getMostActive(top = 50): Promise<string[]> {
    const res = await this.req<{ most_actives: { symbol: string }[] }>(`/v1beta1/screener/stocks/most-actives?by=dollar_volume&top=${top}`);
    return (res.most_actives ?? []).map((m) => m.symbol);
  }
}

import type { Mode } from '../config.js';

export interface Account {
  accountNumber: string;
  status: string;
  currency: string;
  cash: number;
  buyingPower: number;
  equity: number;
  lastEquity: number;
  longMarketValue: number;
  shortMarketValue: number;
  multiplier: number;
  tradingBlocked: boolean;
  accountBlocked: boolean;
  patternDayTrader: boolean;
  daytradeCount: number;
}

export interface Position {
  symbol: string;
  qty: number;
  side: 'long' | 'short';
  avgEntryPrice: number;
  currentPrice: number;
  marketValue: number;
  unrealizedPl: number;
  unrealizedPlpc: number;
  changeToday: number;
  assetClass: string;
}

export interface BrokerOrder {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  filledQty: number;
  filledAvgPrice: number | null;
  type: string;
  orderClass: string;
  status: string;
  limitPrice: number | null;
  stopPrice: number | null;
  submittedAt: string | null;
  filledAt: string | null;
  updatedAt: string | null;
  legs: BrokerOrder[];
  raw: unknown;
}

export interface OrderRequest {
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  type: 'market' | 'limit' | 'stop';
  timeInForce: 'day' | 'gtc';
  clientOrderId: string;
  limitPrice?: number;
  stopPrice?: number;
  bracket?: { takeProfit: number; stopLoss: number };
}

export interface Clock {
  isOpen: boolean;
  timestamp: string;
  nextOpen: string;
  nextClose: string;
}

export interface Asset {
  symbol: string;
  name: string;
  class: string;
  exchange: string;
  tradable: boolean;
  status: string;
  fractionable: boolean;
}

export interface Bar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Snapshot {
  symbol: string;
  price: number | null;
  priceTime: string | null;
  prevClose: number | null;
  dayVolume: number | null;
  feed: string;
}

export interface NewsItem {
  headline: string;
  summary: string;
  source: string;
  url: string;
  createdAt: string;
  symbols: string[];
}

export interface Activity {
  id: string;
  type: string;
  symbol: string;
  side: string;
  qty: number;
  price: number;
  time: string;
  orderId: string;
}

export interface PortfolioHistory {
  timestamps: string[];
  equity: (number | null)[];
  profitLoss: (number | null)[];
  baseValue: number;
}

export class BrokerError extends Error {
  constructor(
    message: string,
    public status: number | null,
    public retriable: boolean,
    public body?: unknown,
  ) {
    super(message);
  }
}

/** Every broker instance is permanently bound to exactly one mode. */
export interface Broker {
  readonly mode: Mode;
  getAccount(): Promise<Account>;
  getPositions(): Promise<Position[]>;
  getOrders(status: 'open' | 'all', limit?: number): Promise<BrokerOrder[]>;
  getOrder(id: string): Promise<BrokerOrder>;
  getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null>;
  submitOrder(req: OrderRequest): Promise<BrokerOrder>;
  cancelOrder(id: string): Promise<void>;
  replaceStop(id: string, stopPrice: number): Promise<BrokerOrder>;
  getClock(): Promise<Clock>;
  getAsset(symbol: string): Promise<Asset | null>;
  getActivities(limit?: number): Promise<Activity[]>;
  getPortfolioHistory(period: string, timeframe: string): Promise<PortfolioHistory | null>;
}

export interface MarketData {
  /** asof: date (YYYY-MM-DD) used to identify which company a ticker meant, for delisted symbols. */
  getDailyBars(symbols: string[], start: Date, end?: Date, opts?: { asof?: string }): Promise<Record<string, Bar[]>>;
  getSnapshots(symbols: string[]): Promise<Record<string, Snapshot>>;
  /** Minute bars (unadjusted for intraday use). feed 'sip' = all exchanges, needs end >= 15 min ago on the free plan; 'realtime' = the live feed. */
  getIntradayBars(symbols: string[], timeframe: '1Min' | '5Min', start: Date, end: Date, feed: 'sip' | 'realtime'): Promise<Record<string, Bar[]>>;
  getNews(symbols: string[], limit?: number): Promise<NewsItem[]>;
  getMostActive(top?: number): Promise<string[]>;
  readonly realtimeFeed: string;
}

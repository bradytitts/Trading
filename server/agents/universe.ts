/**
 * Base universe: liquid US large caps across sectors. The Scout adds the market's
 * most-active stocks each scan (from Alpaca's screener), then filters everything by
 * price, liquidity and tradability.
 */
export const BASE_UNIVERSE = [
  'AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'AVGO', 'TSLA', 'BRK.B', 'JPM', 'V', 'MA', 'UNH', 'XOM', 'JNJ', 'PG', 'HD',
  'COST', 'LLY', 'ABBV', 'MRK', 'PEP', 'KO', 'WMT', 'BAC', 'CVX', 'ADBE', 'CRM', 'ORCL', 'AMD', 'NFLX', 'INTC', 'CSCO', 'QCOM',
  'TXN', 'AMAT', 'MU', 'IBM', 'NOW', 'INTU', 'GS', 'MS', 'C', 'WFC', 'AXP', 'BLK', 'SCHW', 'CAT', 'DE', 'GE', 'HON', 'UPS',
  'BA', 'LMT', 'RTX', 'UNP', 'TMO', 'ABT', 'DHR', 'PFE', 'AMGN', 'ISRG', 'MDT', 'MCD', 'SBUX', 'NKE', 'LOW', 'TGT', 'DIS',
  'CMCSA', 'T', 'VZ', 'NEE', 'DUK', 'SO', 'LIN', 'SHW', 'FCX', 'COP', 'SLB', 'PLD', 'AMT', 'UBER', 'PANW', 'CRWD', 'ANET',
];

/** Fixed, sector-diversified basket for backtests (chosen in advance, not by recent performance). */
export const BACKTEST_BASKET = [
  'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'JPM', 'XOM', 'JNJ', 'PG', 'HD', 'KO', 'WMT', 'CVX', 'CSCO', 'TXN', 'GS', 'CAT', 'HON',
  'UNP', 'ABT', 'PFE', 'MCD', 'NKE', 'DIS', 'VZ', 'NEE', 'LIN', 'COP', 'AMGN', 'LOW', 'IBM',
];

export const MARKET_PROXIES = ['SPY', 'QQQ'];

/**
 * Fixed pairs of same-industry companies for the pairs (relative value) strategy, chosen in
 * advance by business similarity, not by recent performance. Each symbol has one partner.
 */
export const PAIRS: [string, string][] = [
  ['KO', 'PEP'], ['V', 'MA'], ['HD', 'LOW'], ['XOM', 'CVX'], ['JPM', 'BAC'], ['GS', 'MS'], ['DUK', 'SO'],
  ['T', 'VZ'], ['MRK', 'PFE'], ['LMT', 'RTX'], ['CAT', 'DE'], ['WMT', 'TGT'], ['QCOM', 'TXN'],
];
export const PARTNER: Record<string, string> = Object.fromEntries(PAIRS.flatMap(([a, b]) => [[a, b], [b, a]]));
export const PAIR_SYMBOLS = PAIRS.flat();

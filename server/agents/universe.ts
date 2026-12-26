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

// ---------------------------------------------------------------------------
// Strategy-search universe (wider, and built to reduce survivorship bias)
// ---------------------------------------------------------------------------

/** Liquid, non-leveraged ETFs: broad market, sectors, bonds, commodities, international. */
export const SEARCH_ETFS = [
  'SPY', 'QQQ', 'IWM', 'DIA', 'MDY', 'XLK', 'XLF', 'XLE', 'XLV', 'XLY', 'XLP', 'XLI', 'XLU', 'XLB', 'XLRE', 'XLC',
  'SMH', 'XBI', 'IBB', 'KRE', 'XHB', 'XRT', 'GDX', 'GLD', 'SLV', 'TLT', 'IEF', 'LQD', 'HYG', 'EFA', 'EEM', 'EWJ', 'FXI', 'VNQ',
];

/**
 * Large, liquid US stocks as of the START of 2016 (roughly the S&P 100 of that time), chosen
 * by what was big then, not by what is big now. Companies that only became large later
 * (IPOs after 2016, recent winners) are deliberately not added: that would be look-ahead.
 */
export const SEARCH_STOCKS_2016 = [
  'AAPL', 'ABBV', 'ABT', 'ACN', 'AIG', 'ALL', 'AMGN', 'AMZN', 'AXP', 'BA', 'BAC', 'BIIB', 'BK', 'BLK', 'BMY', 'BRK.B', 'C',
  'CAT', 'CL', 'CMCSA', 'COF', 'COP', 'COST', 'CSCO', 'CVS', 'CVX', 'DHR', 'DIS', 'DUK', 'EMR', 'EXC', 'F', 'FDX', 'GD',
  'GE', 'GILD', 'GM', 'GOOGL', 'GS', 'HAL', 'HD', 'HON', 'IBM', 'INTC', 'JNJ', 'JPM', 'KHC', 'KMI', 'KO', 'LLY', 'LMT',
  'LOW', 'MA', 'MCD', 'MDLZ', 'MDT', 'MET', 'META', 'MMM', 'MO', 'MRK', 'MS', 'MSFT', 'NEE', 'NKE', 'ORCL', 'OXY', 'PEP',
  'PFE', 'PG', 'PM', 'PYPL', 'QCOM', 'SBUX', 'SLB', 'SO', 'SPG', 'T', 'TGT', 'TXN', 'UNH', 'UNP', 'UPS', 'USB', 'V', 'VZ',
  'WFC', 'WMT', 'XOM', 'DE', 'RTX', 'NVDA', 'AVGO', 'ADBE', 'CRM', 'NFLX', 'AMD', 'MU', 'AMAT', 'M', 'KSS', 'GPS', 'BBY',
  'HPQ', 'XRX', 'DVN', 'APA', 'FCX', 'NEM', 'X',
];

/**
 * Large companies that were trading in 2016 but later stopped: acquired, taken private,
 * merged or failed. Leaving them out would only test the survivors and make every
 * strategy look better than it was. `lastYear` is the year trading ended; bars after
 * that year are dropped so a later reuse of the ticker can't contaminate the data.
 */
export const DELISTED: { symbol: string; lastYear: number; note: string }[] = [
  { symbol: 'EMC', lastYear: 2016, note: 'acquired by Dell' },
  { symbol: 'LNKD', lastYear: 2016, note: 'acquired by Microsoft' },
  { symbol: 'YHOO', lastYear: 2017, note: 'became Altaba' },
  { symbol: 'RAI', lastYear: 2017, note: 'acquired by BAT' },
  { symbol: 'STJ', lastYear: 2017, note: 'acquired by Abbott' },
  { symbol: 'MON', lastYear: 2018, note: 'acquired by Bayer' },
  { symbol: 'TWX', lastYear: 2018, note: 'acquired by AT&T' },
  { symbol: 'ESRX', lastYear: 2018, note: 'acquired by Cigna' },
  { symbol: 'AET', lastYear: 2018, note: 'acquired by CVS' },
  { symbol: 'COL', lastYear: 2018, note: 'acquired by United Technologies' },
  { symbol: 'CELG', lastYear: 2019, note: 'acquired by Bristol-Myers' },
  { symbol: 'CHK', lastYear: 2020, note: 'bankruptcy' },
  { symbol: 'TWTR', lastYear: 2022, note: 'taken private' },
  { symbol: 'XLNX', lastYear: 2022, note: 'acquired by AMD' },
  { symbol: 'CERN', lastYear: 2022, note: 'acquired by Oracle' },
  { symbol: 'CTXS', lastYear: 2022, note: 'taken private' },
  { symbol: 'ATVI', lastYear: 2023, note: 'acquired by Microsoft' },
  { symbol: 'SIVB', lastYear: 2023, note: 'bank failure' },
  { symbol: 'FRC', lastYear: 2023, note: 'bank failure' },
  { symbol: 'BBBY', lastYear: 2023, note: 'bankruptcy' },
  { symbol: 'PXD', lastYear: 2024, note: 'acquired by Exxon' },
  { symbol: 'MRO', lastYear: 2024, note: 'acquired by ConocoPhillips' },
  { symbol: 'WBA', lastYear: 2025, note: 'taken private' },
  { symbol: 'JNPR', lastYear: 2025, note: 'acquired by HPE' },
  { symbol: 'HES', lastYear: 2025, note: 'acquired by Chevron' },
  { symbol: 'ANSS', lastYear: 2025, note: 'acquired by Synopsys' },
  { symbol: 'DFS', lastYear: 2025, note: 'acquired by Capital One' },
];

/** Everything the search tests on, including the delisted names. */
export const SEARCH_UNIVERSE = [...new Set([...SEARCH_ETFS, ...SEARCH_STOCKS_2016, ...PAIR_SYMBOLS, ...DELISTED.map((d) => d.symbol)])];
/** What can actually be traded today (delisted names removed). */
export const SEARCH_TRADABLE = SEARCH_UNIVERSE.filter((s) => !DELISTED.some((d) => d.symbol === s));

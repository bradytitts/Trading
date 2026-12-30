import path from 'node:path';

function env(name: string, fallback = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v.trim();
}

export type Mode = 'paper' | 'live';
export const MODES: Mode[] = ['paper', 'live'];

export function isMode(x: unknown): x is Mode {
  return x === 'paper' || x === 'live';
}

export const config = {
  port: Number(env('PORT', '8080')),
  production: env('NODE_ENV') === 'production',
  appPassword: env('APP_PASSWORD'),
  sessionSecret: env('SESSION_SECRET'),
  dataDir: path.resolve(env('DATA_DIR', './data')),
  dataFeed: (env('ALPACA_DATA_FEED', 'iex') === 'sip' ? 'sip' : 'iex') as 'iex' | 'sip',
  openaiKey: env('OPENAI_API_KEY'),
  openaiModel: env('OPENAI_MODEL', 'gpt-4o-mini'),
  /** SEC asks every automated client to identify itself: "App-name contact@email". Needed for insider and company data. */
  secUserAgent: env('SEC_USER_AGENT'),
  allowLiveTrading: env('ALLOW_LIVE_TRADING').toLowerCase() === 'true',
  alpaca: {
    paper: {
      keyId: env('ALPACA_PAPER_KEY_ID'),
      secret: env('ALPACA_PAPER_SECRET_KEY'),
      tradingUrl: 'https://paper-api.alpaca.markets',
    },
    live: {
      keyId: env('ALPACA_LIVE_KEY_ID'),
      secret: env('ALPACA_LIVE_SECRET_KEY'),
      tradingUrl: 'https://api.alpaca.markets',
    },
    dataUrl: 'https://data.alpaca.markets',
  },
};

export function credentialsConfigured(mode: Mode): boolean {
  const c = config.alpaca[mode];
  return Boolean(c.keyId && c.secret);
}

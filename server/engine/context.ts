import { credentialsConfigured, type Mode } from '../config.js';
import { AlpacaBroker, AlpacaMarketData } from '../broker/alpaca.js';
import type { Broker, MarketData } from '../broker/types.js';

/** Everything an engine cycle needs, bound to one mode. Contexts are never shared across modes. */
export interface ModeContext {
  mode: Mode;
  broker: Broker;
  data: MarketData;
}

type Factory = (mode: Mode) => ModeContext | null;

const defaultFactory: Factory = (mode) => {
  if (!credentialsConfigured(mode)) return null;
  return { mode, broker: new AlpacaBroker(mode), data: new AlpacaMarketData(mode) };
};

let factory: Factory = defaultFactory;
const cache = new Map<Mode, ModeContext | null>();

export function getContext(mode: Mode): ModeContext | null {
  if (!cache.has(mode)) cache.set(mode, factory(mode));
  const ctx = cache.get(mode) ?? null;
  if (ctx && (ctx.mode !== mode || ctx.broker.mode !== mode)) throw new Error('Mode context mismatch: refusing to continue');
  return ctx;
}

/** Tests only. */
export function setContextFactory(f: Factory | null) {
  factory = f ?? defaultFactory;
  cache.clear();
}

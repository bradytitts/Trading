import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { config, type Mode } from './config.js';

export type DB = Database.Database;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  mode TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT
);

CREATE TABLE IF NOT EXISTS cycles (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  kind TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  summary TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  cycle_id TEXT,
  ts TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  symbol TEXT,
  summary TEXT NOT NULL,
  payload TEXT,
  ai_used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_mode_ts ON agent_messages(mode, id DESC);

CREATE TABLE IF NOT EXISTS equity_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  ts TEXT NOT NULL,
  equity REAL NOT NULL,
  cash REAL NOT NULL,
  buying_power REAL NOT NULL,
  long_market_value REAL NOT NULL,
  last_equity REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_equity_mode_ts ON equity_snapshots(mode, ts);

CREATE TABLE IF NOT EXISTS strategies (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  name TEXT NOT NULL,
  template TEXT NOT NULL,
  params TEXT NOT NULL,
  status TEXT NOT NULL,
  rationale TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deployed_at TEXT,
  retired_at TEXT,
  status_reason TEXT,
  backtest_id TEXT,
  ai_used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS backtests (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  strategy_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  symbols TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  split_date TEXT,
  costs TEXT NOT NULL,
  in_sample TEXT NOT NULL,
  out_sample TEXT NOT NULL,
  qualified INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  equity_curve TEXT,
  sample_trades TEXT
);

CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  cycle_id TEXT,
  ts TEXT NOT NULL,
  regime TEXT,
  results TEXT NOT NULL,
  universe_size INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS research (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  cycle_id TEXT,
  ts TEXT NOT NULL,
  symbol TEXT NOT NULL,
  data TEXT NOT NULL,
  note TEXT,
  ai_used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  symbol TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT 'long',
  strategy_id TEXT,
  status TEXT NOT NULL,
  qty REAL NOT NULL,
  planned_entry REAL,
  entry_price REAL,
  entry_at TEXT,
  exit_price REAL,
  exit_at TEXT,
  exit_reason TEXT,
  stop_price REAL,
  target_price REAL,
  initial_stop REAL,
  max_hold_days INTEGER,
  realized_pl REAL,
  realized_plpc REAL,
  reasoning TEXT,
  research_id INTEGER,
  cycle_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trades_mode_status ON trades(mode, status);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  client_order_id TEXT NOT NULL UNIQUE,
  broker_order_id TEXT,
  parent_broker_order_id TEXT,
  trade_id TEXT,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  qty REAL NOT NULL,
  type TEXT NOT NULL,
  order_class TEXT,
  leg TEXT,
  purpose TEXT NOT NULL,
  status TEXT NOT NULL,
  filled_qty REAL NOT NULL DEFAULT 0,
  filled_avg_price REAL,
  limit_price REAL,
  stop_price REAL,
  submitted_at TEXT,
  filled_at TEXT,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  error TEXT,
  raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_mode_status ON orders(mode, status);

CREATE TABLE IF NOT EXISTS risk_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('paper','live')),
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  symbol TEXT,
  approved INTEGER,
  details TEXT
);

-- Pre-registered strategy search (paper only). Every tested strategy is logged, pass or fail.
CREATE TABLE IF NOT EXISTS search_runs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode = 'paper'),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  progress TEXT,
  rules TEXT NOT NULL,
  limits TEXT NOT NULL,
  universe TEXT,
  bar TEXT,
  tested INTEGER NOT NULL DEFAULT 0,
  cumulative_tested INTEGER,
  outcome TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS search_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode = 'paper'),
  seq INTEGER NOT NULL,
  family TEXT NOT NULL,
  template TEXT NOT NULL,
  params TEXT NOT NULL,
  rationale TEXT NOT NULL,
  stats TEXT,
  passed INTEGER NOT NULL DEFAULT 0,
  fail_reasons TEXT,
  score REAL,
  finalist INTEGER NOT NULL DEFAULT 0,
  holdout TEXT,
  holdout_at TEXT,
  strategy_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_tests_run ON search_tests(run_id);

-- Public research data (not account data; shared by both modes).
CREATE TABLE IF NOT EXISTS alt_insider_buys (
  accession TEXT NOT NULL,
  owner_cik TEXT NOT NULL,
  symbol TEXT NOT NULL,
  filed TEXT NOT NULL,
  trans_date TEXT,
  shares REAL,
  price REAL,
  value REAL,
  owner_name TEXT,
  relationship TEXT,
  PRIMARY KEY (accession, owner_cik, trans_date, shares, price)
);
CREATE INDEX IF NOT EXISTS idx_alt_insider_sym ON alt_insider_buys(symbol, filed);
CREATE TABLE IF NOT EXISTS alt_fundamentals (
  symbol TEXT NOT NULL,
  period_end TEXT NOT NULL,
  filed TEXT NOT NULL,
  revenue REAL,
  net_income REAL,
  PRIMARY KEY (symbol, period_end)
);
CREATE TABLE IF NOT EXISTS alt_short_volume (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  short_vol REAL NOT NULL,
  total_vol REAL NOT NULL,
  PRIMARY KEY (symbol, date)
);
CREATE TABLE IF NOT EXISTS alt_symbol_cik (symbol TEXT PRIMARY KEY, cik TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS alt_files (key TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS alt_status (source TEXT PRIMARY KEY, updated_at TEXT, ok INTEGER, detail TEXT);
`;

/** Additive migrations for databases created by earlier versions. */
function migrate(db: DB) {
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols('trades').includes('high_water')) db.exec('ALTER TABLE trades ADD COLUMN high_water REAL');
  if (!cols('strategies').includes('overlay')) db.exec('ALTER TABLE strategies ADD COLUMN overlay TEXT');
  if (!cols('search_tests').includes('overlay')) db.exec('ALTER TABLE search_tests ADD COLUMN overlay TEXT');
}

let instance: DB | null = null;

export function openDb(file?: string): DB {
  const target = file ?? path.join(config.dataDir, 'trading-lab.db');
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new Database(target);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export function getDb(): DB {
  if (!instance) instance = openDb();
  return instance;
}

/** For tests: replace the process-wide database. */
export function setDb(db: DB) {
  instance = db;
}

export const now = () => new Date().toISOString();

export function getSetting<T>(key: string, fallback: T): T {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(key: string, value: unknown) {
  getDb()
    .prepare('INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, JSON.stringify(value), now());
}

export function audit(mode: Mode | null, actor: string, action: string, details?: unknown) {
  getDb()
    .prepare('INSERT INTO audit_log(ts, mode, actor, action, details) VALUES (?, ?, ?, ?, ?)')
    .run(now(), mode, actor, action, details === undefined ? null : JSON.stringify(details));
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function newId(prefix: string) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

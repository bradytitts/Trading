import { Router, type NextFunction, type Request, type Response } from 'express';
import { config, credentialsConfigured, isMode, MODES, type Mode } from '../config.js';
import { audit, getDb, getSetting, parseJson } from '../db.js';
import { AiBudget, aiAvailable } from '../ai/openai.js';
import { allHealth } from '../health.js';
import { clearSession, issueSession, loginAllowed, passwordMatches, recordLoginFailure, requireAuth } from '../auth.js';
import { AGENTS } from '../agents/bus.js';
import { cancelEntryOrders, cancelSellOrdersFor, submitTracked } from '../agents/execution.js';
import { exitTrade } from '../agents/portfolio.js';
import { accountMetrics, RETIREMENT, strategyLiveStats } from '../agents/performance.js';
import { insertStrategy, interpretSuggestion, loadStrategies, pendingUserSuggestions, setStrategyStatus, USER_CREATOR } from '../agents/strategy.js';
import { post } from '../agents/bus.js';
import { completedBars } from '../agents/scout.js';
import { evaluateStrategy, QUALIFICATION, ROBUSTNESS } from '../engine/backtester.js';
import { getContext } from '../engine/context.js';
import { accountModeCheck, buildRiskState, lastOrders, runCycle, runningCycle } from '../engine/orchestrator.js';
import { assessAccount } from '../engine/riskEngine.js';
import { searchSummary, searchTests, startSearch } from '../engine/search.js';
import { altStatus, recentInsiderBuys, startAltRefresh } from '../data/altdata.js';
import {
  clearRiskHalt, getEngineSettings, getHalt, getLimits, getLiveActivation, getPeakEquity, keyFingerprint, LIMIT_BOUNDS, ENGINE_BOUNDS, limitsHash,
  liveOrderGate, resetPeakEquity, setEmergency, setEngineSettings, setLimitsByHuman, setLiveActivation, validateLimits,
} from '../engine/state.js';
import { backtestSymbols, sanitizeParams, TEMPLATES, dailyTemplates } from '../engine/strategies.js';
import { tradesByStatus, type TradeRow } from '../engine/trades.js';

type H = (req: Request, res: Response) => Promise<unknown> | unknown;
const wrap = (fn: H) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);

function modeOf(req: Request): Mode {
  const m = req.params.mode;
  if (!isMode(m)) throw Object.assign(new Error('Unknown mode'), { status: 400 });
  return m;
}

function ctxOrFail(mode: Mode) {
  const ctx = getContext(mode);
  if (!ctx) throw Object.assign(new Error(`Alpaca ${mode} API keys are not configured. See Settings → Setup.`), { status: 409 });
  return ctx;
}

function requirePassword(req: Request) {
  if (!passwordMatches(req.body?.password)) throw Object.assign(new Error('Password incorrect'), { status: 403 });
}

export function apiRouter() {
  const r = Router();

  /* ---------- Auth (public) ---------- */
  r.post('/auth/login', (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (!config.appPassword) return res.status(500).json({ error: 'APP_PASSWORD is not set on the server. See setup instructions.' });
    if (!loginAllowed(ip)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
    if (!passwordMatches(req.body?.password)) {
      recordLoginFailure(ip);
      audit(null, 'user', 'login_failed', { ip });
      return res.status(401).json({ error: 'Wrong password' });
    }
    const token = issueSession(res);
    audit(null, 'user', 'login', { ip });
    res.json({ ok: true, token });
  });
  r.post('/auth/logout', (_req, res) => {
    clearSession(res);
    res.json({ ok: true });
  });
  r.get('/ping', (_req, res) => res.json({ ok: true, time: new Date().toISOString(), version: (process.env.RAILWAY_GIT_COMMIT_SHA ?? 'dev').slice(0, 7) }));

  r.use(requireAuth);

  /* ---------- Global status ---------- */
  r.get('/status', (_req, res) => {
    const modes = Object.fromEntries(MODES.map((m) => [m, {
      configured: credentialsConfigured(m),
      engine: getEngineSettings(m),
      halt: getHalt(m),
      running: runningCycle(m),
      lastCycle: getDb().prepare('SELECT * FROM cycles WHERE mode = ? ORDER BY started_at DESC LIMIT 1').get(m) ?? null,
      deployedStrategies: loadStrategies(m, 'deployed').length,
    }]));
    res.json({
      modes,
      live: { gate: liveOrderGate(), activation: getLiveActivation(), envAllowsLive: config.allowLiveTrading },
      ai: { available: aiAvailable(), model: config.openaiModel },
      data: { realtimeFeed: config.dataFeed, historical: 'SIP consolidated, ≥15 min delayed' },
      serverTime: new Date().toISOString(),
    });
  });

  r.get('/health', (_req, res) => {
    let dbOk = true;
    try {
      getDb().prepare('SELECT 1').get();
    } catch {
      dbOk = false;
    }
    res.json({
      services: allHealth(),
      database: dbOk,
      running: Object.fromEntries(MODES.map((m) => [m, runningCycle(m)])),
      recentFailures: getDb().prepare("SELECT * FROM cycles WHERE status IN ('failed','interrupted') ORDER BY started_at DESC LIMIT 10").all(),
      uptimeSec: Math.round(process.uptime()),
    });
  });

  r.get('/templates', (_req, res) => res.json({ templates: dailyTemplates().map(({ signals: _s, ...t }) => t), qualification: QUALIFICATION, robustness: ROBUSTNESS, retirement: RETIREMENT }));

  r.get('/audit', (req, res) => {
    const mode = isMode(req.query.mode) ? req.query.mode : null;
    const rows = mode
      ? getDb().prepare('SELECT * FROM audit_log WHERE mode = ? OR mode IS NULL ORDER BY id DESC LIMIT 200').all(mode)
      : getDb().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all();
    res.json({ audit: rows });
  });

  /* ---------- Live activation (live only) ---------- */
  r.get('/live/activation', (_req, res) => {
    const a = getLiveActivation();
    const limits = getLimits('live');
    res.json({
      activation: a,
      gate: liveOrderGate(),
      steps: {
        envAllowsLive: config.allowLiveTrading,
        credentials: credentialsConfigured('live'),
        accountVerified: Boolean(a.verifiedAccount && a.verifiedAccount.keyFingerprint === keyFingerprint(config.alpaca.live.keyId)),
        riskVerified: Boolean(a.riskAck && a.riskAck.hash === limitsHash(limits)),
        confirmed: Boolean(a.confirmedAt) && a.enabled,
      },
      limits,
      limitsHash: limitsHash(limits),
    });
  });
  r.post('/live/activation/verify-account', wrap(async (_req, res) => {
    const ctx = ctxOrFail('live');
    const acct = await ctx.broker.getAccount();
    const problems: string[] = [];
    if (acct.accountNumber.startsWith('PA')) problems.push('These keys belong to a PAPER account. Use your live account keys.');
    if (acct.status !== 'ACTIVE') problems.push(`Account status is ${acct.status}, not ACTIVE`);
    if (acct.tradingBlocked || acct.accountBlocked) problems.push('Account is blocked from trading');
    if (acct.currency !== 'USD') problems.push(`Account currency ${acct.currency} not supported`);
    if (acct.equity <= 0) problems.push('Account has no equity');
    if (problems.length) {
      audit('live', 'user', 'live_verify_failed', { problems });
      return res.status(400).json({ ok: false, problems });
    }
    const a = getLiveActivation();
    setLiveActivation({ ...a, enabled: false, confirmedAt: null, verifiedAccount: { accountNumber: acct.accountNumber, status: acct.status, currency: acct.currency, verifiedAt: new Date().toISOString(), keyFingerprint: keyFingerprint(config.alpaca.live.keyId) } });
    audit('live', 'user', 'live_account_verified', { accountNumber: acct.accountNumber });
    res.json({ ok: true, account: { accountNumber: acct.accountNumber, equity: acct.equity, cash: acct.cash, buyingPower: acct.buyingPower, multiplier: acct.multiplier, patternDayTrader: acct.patternDayTrader } });
  }));
  r.post('/live/activation/ack-risk', wrap(async (req, res) => {
    requirePassword(req);
    const limits = getLimits('live');
    if (req.body?.limitsHash !== limitsHash(limits)) return res.status(409).json({ error: 'Limits changed since you reviewed them. Reload and review again.' });
    const a = getLiveActivation();
    setLiveActivation({ ...a, riskAck: { hash: limitsHash(limits), at: new Date().toISOString() } });
    audit('live', 'user', 'live_risk_acknowledged', { limits });
    res.json({ ok: true });
  }));
  r.post('/live/activation/confirm', wrap(async (req, res) => {
    requirePassword(req);
    if (req.body?.confirmText !== 'ENABLE LIVE TRADING') return res.status(400).json({ error: 'Type ENABLE LIVE TRADING exactly to confirm' });
    const a = getLiveActivation();
    const missing: string[] = [];
    if (!config.allowLiveTrading) missing.push('Set ALLOW_LIVE_TRADING=true on the server');
    if (!a.verifiedAccount) missing.push('Verify the live account first');
    if (!a.riskAck || a.riskAck.hash !== limitsHash(getLimits('live'))) missing.push('Review and accept the live risk limits first');
    if (missing.length) return res.status(400).json({ error: missing.join('; ') });
    // Re-check the account right before enabling.
    const acct = await ctxOrFail('live').broker.getAccount();
    const err = accountModeCheck('live', acct);
    if (err) return res.status(400).json({ error: err });
    setLiveActivation({ ...a, enabled: true, confirmedAt: new Date().toISOString() });
    audit('live', 'user', 'live_trading_enabled', { accountNumber: acct.accountNumber });
    res.json({ ok: true, gate: liveOrderGate() });
  }));
  r.post('/live/activation/disable', (_req, res) => {
    const a = getLiveActivation();
    setLiveActivation({ ...a, enabled: false, confirmedAt: null });
    setEngineSettings('live', { autopilot: false });
    audit('live', 'user', 'live_trading_disabled', {});
    res.json({ ok: true });
  });

  /* ---------- Per-mode routes ---------- */
  const m = Router({ mergeParams: true });

  m.post('/test-connection', wrap(async (req, res) => {
    const mode = modeOf(req);
    const ctx = ctxOrFail(mode);
    const out: Record<string, unknown> = {};
    try {
      const acct = await ctx.broker.getAccount();
      out.account = { ok: true, accountNumber: acct.accountNumber, status: acct.status, equity: acct.equity };
      out.modeCheck = accountModeCheck(mode, acct) ?? 'ok';
    } catch (e) {
      out.account = { ok: false, error: (e as Error).message };
    }
    try {
      const clk = await ctx.broker.getClock();
      out.clock = { ok: true, ...clk };
    } catch (e) {
      out.clock = { ok: false, error: (e as Error).message };
    }
    try {
      const snap = await ctx.data.getSnapshots(['SPY']);
      out.marketData = { ok: true, feed: ctx.data.realtimeFeed, spy: snap.SPY ?? null };
    } catch (e) {
      out.marketData = { ok: false, error: (e as Error).message };
    }
    audit(mode, 'user', 'test_connection', out);
    res.json(out);
  }));

  m.get('/account', wrap(async (req, res) => {
    const mode = modeOf(req);
    const ctx = ctxOrFail(mode);
    const [account, clock, positions] = await Promise.all([ctx.broker.getAccount(), ctx.broker.getClock(), ctx.broker.getPositions()]);
    const eng = getEngineSettings(mode);
    const modeError = accountModeCheck(mode, account);
    res.json({
      account,
      clock,
      positions,
      modeError,
      derived: {
        dailyPl: account.equity - account.lastEquity,
        dailyPlPct: account.lastEquity ? (account.equity / account.lastEquity - 1) * 100 : null,
        totalPl: account.equity - eng.startingBalance,
        totalPlPct: (account.equity / eng.startingBalance - 1) * 100,
        startingBalance: eng.startingBalance,
        unrealizedPl: positions.reduce((a, p) => a + p.unrealizedPl, 0),
        exposurePct: account.equity ? (account.longMarketValue / account.equity) * 100 : 0,
        startingBalanceMismatch: mode === 'paper' && Math.abs(account.equity - eng.startingBalance) / eng.startingBalance > 0.5,
      },
      dataSource: `Alpaca ${mode} account (live from broker)`,
      fetchedAt: new Date().toISOString(),
    });
  }));

  m.get('/portfolio-history', wrap(async (req, res) => {
    const mode = modeOf(req);
    const ctx = ctxOrFail(mode);
    const period = ['1D', '1W', '1M', '3M', '1A', 'all'].includes(String(req.query.period)) ? String(req.query.period) : '1M';
    const timeframe = period === '1D' ? '5Min' : period === '1W' ? '1H' : '1D';
    res.json({ history: await ctx.broker.getPortfolioHistory(period, timeframe), period });
  }));

  m.get('/equity-snapshots', (req, res) => {
    const mode = modeOf(req);
    res.json({ snapshots: getDb().prepare('SELECT ts, equity, cash FROM equity_snapshots WHERE mode = ? ORDER BY ts DESC LIMIT 2000').all(mode).reverse() });
  });

  m.get('/trades', (req, res) => {
    const mode = modeOf(req);
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const rows = status
      ? getDb().prepare('SELECT t.*, s.name AS strategy_name FROM trades t LEFT JOIN strategies s ON s.id = t.strategy_id WHERE t.mode = ? AND t.status = ? ORDER BY t.created_at DESC LIMIT 500').all(mode, status)
      : getDb().prepare('SELECT t.*, s.name AS strategy_name FROM trades t LEFT JOIN strategies s ON s.id = t.strategy_id WHERE t.mode = ? ORDER BY t.created_at DESC LIMIT 500').all(mode);
    res.json({ trades: rows });
  });

  m.get('/trades/:id', (req, res) => {
    const mode = modeOf(req);
    const t = getDb().prepare('SELECT t.*, s.name AS strategy_name, s.template AS strategy_template FROM trades t LEFT JOIN strategies s ON s.id = t.strategy_id WHERE t.mode = ? AND t.id = ?').get(mode, req.params.id);
    if (!t) return res.status(404).json({ error: 'Not found' });
    const orders = getDb().prepare('SELECT id, client_order_id, broker_order_id, symbol, side, qty, type, order_class, leg, purpose, status, filled_qty, filled_avg_price, limit_price, stop_price, submitted_at, filled_at, created_at, updated_at, error FROM orders WHERE mode = ? AND trade_id = ? ORDER BY id').all(mode, req.params.id);
    const research = (t as TradeRow).research_id ? getDb().prepare('SELECT * FROM research WHERE mode = ? AND id = ?').get(mode, (t as TradeRow).research_id) : null;
    const messages = getDb().prepare('SELECT * FROM agent_messages WHERE mode = ? AND cycle_id = ? AND (symbol = ? OR symbol IS NULL) ORDER BY id').all(mode, (t as TradeRow).cycle_id, (t as TradeRow).symbol);
    res.json({ trade: t, orders, research, messages });
  });

  m.post('/trades/:id/close', wrap(async (req, res) => {
    const mode = modeOf(req);
    requirePassword(req);
    const ctx = ctxOrFail(mode);
    const t = tradesByStatus(mode, ['open']).find((x) => x.id === req.params.id);
    if (!t) return res.status(404).json({ error: 'Open trade not found' });
    const acct = await ctx.broker.getAccount();
    const rs = await buildRiskState(ctx, acct, await ctx.broker.getPositions());
    audit(mode, 'user', 'manual_close_requested', { tradeId: t.id, symbol: t.symbol });
    res.json(await exitTrade(ctx, null, t, 'closed manually by user', rs));
  }));

  m.get('/orders', (req, res) => res.json({ orders: lastOrders(modeOf(req), 300).map((o) => ({ ...o, raw: undefined })) }));

  m.get('/broker-orders', wrap(async (req, res) => {
    const ctx = ctxOrFail(modeOf(req));
    res.json({ orders: (await ctx.broker.getOrders('all', 200)).map(({ raw: _r, ...o }) => ({ ...o, legs: o.legs.map(({ raw: _x, ...l }) => l) })) });
  }));

  m.get('/activities', wrap(async (req, res) => {
    const ctx = ctxOrFail(modeOf(req));
    res.json({ activities: await ctx.broker.getActivities(100) });
  }));

  m.get('/agents', (req, res) => {
    const mode = modeOf(req);
    const db = getDb();
    const agents = AGENTS.map((a) => ({
      ...a,
      last: db.prepare('SELECT * FROM agent_messages WHERE mode = ? AND agent = ? ORDER BY id DESC LIMIT 1').get(mode, a.id) ?? null,
      counts: db.prepare("SELECT kind, COUNT(*) n FROM agent_messages WHERE mode = ? AND agent = ? AND ts > datetime('now','-7 days') GROUP BY kind").all(mode, a.id),
    }));
    res.json({ agents, running: runningCycle(mode), aiAvailable: aiAvailable() });
  });

  m.get('/agents/messages', (req, res) => {
    const mode = modeOf(req);
    const limit = Math.min(500, Number(req.query.limit) || 100);
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
    const agent = typeof req.query.agent === 'string' && req.query.agent ? req.query.agent : null;
    const rows = agent
      ? getDb().prepare('SELECT * FROM agent_messages WHERE mode = ? AND agent = ? AND id < ? ORDER BY id DESC LIMIT ?').all(mode, agent, before, limit)
      : getDb().prepare('SELECT * FROM agent_messages WHERE mode = ? AND id < ? ORDER BY id DESC LIMIT ?').all(mode, before, limit);
    res.json({ messages: rows });
  });

  m.get('/cycles', (req, res) => {
    res.json({ cycles: getDb().prepare('SELECT * FROM cycles WHERE mode = ? ORDER BY started_at DESC LIMIT 50').all(modeOf(req)), running: runningCycle(modeOf(req)) });
  });

  m.post('/cycles/run', wrap(async (req, res) => {
    const mode = modeOf(req);
    const kind = req.body?.kind;
    if (!['full', 'monitor', 'develop'].includes(kind)) return res.status(400).json({ error: 'kind must be full, monitor or develop' });
    ctxOrFail(mode);
    if (runningCycle(mode)) return res.status(409).json({ error: 'A cycle is already running' });
    audit(mode, 'user', 'manual_cycle', { kind });
    void runCycle(mode, kind, 'manual');
    res.json({ ok: true, started: true });
  }));

  m.get('/scans/latest', (req, res) => {
    const row = getDb().prepare('SELECT * FROM scans WHERE mode = ? ORDER BY id DESC LIMIT 1').get(modeOf(req)) as { regime: string; results: string; ts: string; universe_size: number } | undefined;
    if (!row) return res.json({ scan: null });
    res.json({ scan: { ts: row.ts, universeSize: row.universe_size, regime: parseJson(row.regime, null), ...parseJson(row.results, {}) } });
  });

  m.get('/research', (req, res) => {
    const mode = modeOf(req);
    const sym = typeof req.query.symbol === 'string' ? req.query.symbol.toUpperCase() : null;
    const rows = sym
      ? getDb().prepare('SELECT id, ts, symbol, note, ai_used FROM research WHERE mode = ? AND symbol = ? ORDER BY id DESC LIMIT 20').all(mode, sym)
      : getDb().prepare('SELECT id, ts, symbol, note, ai_used FROM research WHERE mode = ? ORDER BY id DESC LIMIT 50').all(mode);
    res.json({ research: rows });
  });

  m.get('/strategies', (req, res) => {
    const mode = modeOf(req);
    const rows = loadStrategies(mode).map((s) => {
      const bt = s.backtest_id ? (getDb().prepare('SELECT id, in_sample, out_sample, qualified, verdict, period_start, period_end, split_date FROM backtests WHERE id = ?').get(s.backtest_id) as Record<string, string> | undefined) : undefined;
      return {
        ...s,
        templateName: TEMPLATES[s.template]?.name ?? s.template,
        backtest: bt ? { id: bt.id, inSample: parseJson(bt.in_sample, null), outSample: parseJson(bt.out_sample, null), qualified: Boolean(bt.qualified), verdict: parseJson(bt.verdict, null), periodStart: bt.period_start, periodEnd: bt.period_end, splitDate: bt.split_date } : null,
        live: strategyLiveStats(mode, s.id),
      };
    });
    res.json({ strategies: rows });
  });

  /**
   * Suggest a strategy: plain-English text (needs OpenAI), or a template + params picked by hand.
   * It is queued for the strategy lab and faces exactly the same backtest, robustness and Critic checks.
   */
  m.post('/strategies/suggest', wrap(async (req, res) => {
    const mode = modeOf(req);
    ctxOrFail(mode);
    if (pendingUserSuggestions(mode).length >= 5) return res.status(429).json({ error: 'You already have 5 ideas waiting to be tested. Wait for those results first.' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 600) : '';
    let template: string;
    let rawParams: Record<string, unknown>;
    let name = typeof req.body?.name === 'string' ? req.body.name.slice(0, 60) : '';
    let interpretation = '';
    let notIncluded: string[] = [];
    let aiUsed = false;
    if (text) {
      if (text.length < 10) return res.status(400).json({ error: 'Describe the idea in a sentence or two.' });
      if (!aiAvailable()) return res.status(400).json({ error: 'Describing an idea in words needs an OpenAI key. You can still pick a strategy type and settings on the Backtesting page and send it to the lab.' });
      const r = await interpretSuggestion(text, new AiBudget(1));
      if (!r.ok) return res.status(502).json({ error: `The Strategy agent could not read your idea right now (${r.error}). Try again in a minute.` });
      if (!r.data.fits) {
        audit(mode, 'user', 'strategy_suggestion_unsupported', { text, explanation: r.data.explanation });
        return res.json({ ok: false, explanation: r.data.explanation });
      }
      ({ template, params: rawParams, interpretation, notIncluded } = r.data);
      name = name || r.data.name;
      aiUsed = true;
    } else {
      template = String(req.body?.template ?? '');
      rawParams = req.body?.params ?? {};
    }
    const p = sanitizeParams(template, rawParams as Record<string, number>);
    if (!p.ok) return res.status(400).json({ error: p.error });
    const rationale = [
      text ? `Your idea: "${text}"` : 'Picked by you on the Backtesting page',
      interpretation && `How the Strategy agent implemented it: ${interpretation}`,
      notIncluded.length ? `Not included (the app cannot do this): ${notIncluded.join('; ')}` : '',
      ...p.notes,
    ].filter(Boolean).join(' | ');
    const row = insertStrategy(mode, { template, params: p.params, name: name ? `${name} (yours)` : undefined, rationale, createdBy: USER_CREATOR, aiUsed });
    post(mode, null, 'strategy', 'proposal', `You suggested "${row.name}" (${TEMPLATES[template].name}). Queued for backtesting and review.${interpretation ? ` ${interpretation}` : ''}`, { id: row.id, params: p.params, notIncluded }, { aiUsed });
    audit(mode, 'user', 'strategy_suggested', { id: row.id, template, params: p.params, text: text || null });
    const busy = Boolean(runningCycle(mode));
    if (!busy) void runCycle(mode, 'suggest', 'manual');
    res.json({ ok: true, strategy: { id: row.id, name: row.name, template, templateName: TEMPLATES[template].name, params: p.params }, interpretation, notIncluded, adjustments: p.notes, queued: busy });
  }));

  // ---- Pre-registered strategy search: paper only ----
  const paperOnly = (req: Request, res: Response) => {
    if (modeOf(req) !== 'paper') {
      res.status(400).json({ error: 'The strategy search runs in paper mode only.' });
      return false;
    }
    return true;
  };
  m.get('/search', (req, res) => {
    if (!paperOnly(req, res)) return;
    res.json(searchSummary());
  });
  m.get('/search/runs/:id', (req, res) => {
    if (!paperOnly(req, res)) return;
    res.json({ tests: searchTests(req.params.id) });
  });
  m.post('/search/run', (req, res) => {
    if (!paperOnly(req, res)) return;
    const set = (['research', 'ict', 'silver'] as const).find((x) => x === req.body?.set) ?? 'core';
    const r = startSearch(set);
    if (!r.ok) return res.status(409).json({ error: r.error });
    audit('paper', 'user', 'search_started', { runId: r.runId, set });
    res.json(r);
  });
  // Public research data (SEC insider purchases & financials, FINRA short-sale volume).
  m.get('/research-data', (req, res) => {
    if (!paperOnly(req, res)) return;
    res.json(altStatus());
  });
  m.post('/research-data/refresh', (req, res) => {
    if (!paperOnly(req, res)) return;
    const r = startAltRefresh();
    if (!r.ok) return res.status(409).json({ error: r.error });
    audit('paper', 'user', 'research_data_refresh', {});
    res.json(r);
  });
  m.get('/research-data/insiders/:symbol', (req, res) => {
    const sym = String(req.params.symbol).toUpperCase().slice(0, 10);
    res.json({ symbol: sym, purchases: recentInsiderBuys(sym, 25) });
  });

  m.post('/strategies/:id/retire', (req, res) => {
    const mode = modeOf(req);
    const s = loadStrategies(mode).find((x) => x.id === req.params.id);
    if (!s) return res.status(404).json({ error: 'Not found' });
    setStrategyStatus(mode, s.id, 'retired', 'Retired manually by user');
    audit(mode, 'user', 'strategy_retired', { id: s.id });
    res.json({ ok: true });
  });

  m.get('/backtests', (req, res) => {
    const rows = getDb().prepare('SELECT b.id, b.strategy_id, b.created_at, b.qualified, b.out_sample, b.in_sample, b.verdict, s.name, s.template FROM backtests b LEFT JOIN strategies s ON s.id = b.strategy_id WHERE b.mode = ? ORDER BY b.created_at DESC LIMIT 100').all(modeOf(req)) as Record<string, string>[];
    res.json({ backtests: rows.map((b) => ({ ...b, out_sample: parseJson(b.out_sample, null), in_sample: parseJson(b.in_sample, null), verdict: parseJson(b.verdict, null) })) });
  });

  m.get('/backtests/:id', (req, res) => {
    const b = getDb().prepare('SELECT b.*, s.name, s.template, s.params FROM backtests b LEFT JOIN strategies s ON s.id = b.strategy_id WHERE b.mode = ? AND b.id = ?').get(modeOf(req), req.params.id) as Record<string, string> | undefined;
    if (!b) return res.status(404).json({ error: 'Not found' });
    res.json({ backtest: { ...b, symbols: parseJson(b.symbols, []), costs: parseJson(b.costs, {}), in_sample: parseJson(b.in_sample, null), out_sample: parseJson(b.out_sample, null), verdict: parseJson(b.verdict, null), equity_curve: parseJson(b.equity_curve, []), sample_trades: parseJson(b.sample_trades, []), params: parseJson(b.params, {}) } });
  });

  /** Ad-hoc backtest from the Backtesting page. Not stored as a strategy; never deploys. */
  m.post('/backtests/adhoc', wrap(async (req, res) => {
    const mode = modeOf(req);
    const ctx = ctxOrFail(mode);
    const tpl = String(req.body?.template ?? '');
    const p = sanitizeParams(tpl, req.body?.params ?? {});
    if (!p.ok) return res.status(400).json({ error: p.error });
    const eng = getEngineSettings(mode);
    const start = new Date(Date.now() - (eng.backtestYears + 1) * 365 * 86_400_000);
    const raw = await ctx.data.getDailyBars(backtestSymbols(tpl), start);
    const bars = Object.fromEntries(Object.entries(raw).map(([s, b]) => [s, completedBars(b)]));
    const result = evaluateStrategy(tpl, p.params, bars, { slippageBps: eng.slippageBps, commissionPerShare: eng.commissionPerShare, secFeeRate: 0.0000278 }, (raw) => {
      const r = sanitizeParams(tpl, raw);
      return r.ok ? r.params : null;
    });
    res.json({ params: p.params, notes: p.notes, result });
  }));

  m.get('/risk', wrap(async (req, res) => {
    const mode = modeOf(req);
    const limits = getLimits(mode);
    let assessment = null;
    let accountError: string | null = null;
    const ctx = getContext(mode);
    if (ctx) {
      try {
        const a = await ctx.broker.getAccount();
        assessment = { ...assessAccount(a, getPeakEquity(mode), limits), equity: a.equity, cash: a.cash, lastEquity: a.lastEquity, longMarketValue: a.longMarketValue, positions: (await ctx.broker.getPositions()).length };
      } catch (e) {
        accountError = (e as Error).message;
      }
    }
    res.json({
      limits, bounds: LIMIT_BOUNDS, halt: getHalt(mode), peakEquity: getPeakEquity(mode), assessment, accountError,
      events: getDb().prepare('SELECT * FROM risk_events WHERE mode = ? ORDER BY id DESC LIMIT 100').all(mode),
      liveGate: mode === 'live' ? liveOrderGate() : null,
    });
  }));

  m.put('/risk/limits', (req, res) => {
    const mode = modeOf(req);
    requirePassword(req);
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Confirmation required' });
    const v = validateLimits(req.body?.limits ?? {});
    if (!v.ok) return res.status(400).json({ error: v.errors.join('; ') });
    setLimitsByHuman(mode, v.limits);
    res.json({ ok: true, limits: v.limits, liveReverifyRequired: mode === 'live' });
  });

  m.post('/risk/clear-halt', (req, res) => {
    const mode = modeOf(req);
    requirePassword(req);
    clearRiskHalt(mode);
    res.json({ ok: true });
  });

  m.post('/risk/reset-peak', wrap(async (req, res) => {
    const mode = modeOf(req);
    requirePassword(req);
    const a = await ctxOrFail(mode).broker.getAccount();
    resetPeakEquity(mode, a.equity);
    res.json({ ok: true, peakEquity: a.equity });
  }));

  /** Emergency stop: no password so it is one tap. Blocks new orders and cancels open entry orders. */
  m.post('/emergency-stop', wrap(async (req, res) => {
    const mode = modeOf(req);
    setEmergency(mode, true, String(req.body?.reason ?? 'Emergency stop pressed'));
    setEngineSettings(mode, { autopilot: false }, 'emergency-stop');
    const ctx = getContext(mode);
    let result: { cancelled: string[]; errors: string[] } = { cancelled: [], errors: [] };
    if (ctx) {
      try {
        result = await cancelEntryOrders(ctx, null);
      } catch (e) {
        result.errors.push((e as Error).message);
      }
    }
    audit(mode, 'user', 'emergency_stop', result);
    res.json({ ok: true, ...result, note: 'New orders blocked and autopilot turned off. Existing positions and their protective stops were NOT sold.' });
  }));

  m.post('/emergency-stop/release', (req, res) => {
    const mode = modeOf(req);
    requirePassword(req);
    setEmergency(mode, false, 'released by user');
    res.json({ ok: true, note: 'Emergency stop released. Autopilot stays off until you turn it on.' });
  });

  /** Liquidation: separate, deliberate action. */
  m.post('/liquidate', wrap(async (req, res) => {
    const mode = modeOf(req);
    requirePassword(req);
    if (req.body?.confirmText !== 'SELL EVERYTHING') return res.status(400).json({ error: 'Type SELL EVERYTHING to confirm' });
    const ctx = ctxOrFail(mode);
    setEmergency(mode, true, 'Liquidation requested');
    setEngineSettings(mode, { autopilot: false }, 'liquidation');
    await cancelEntryOrders(ctx, null);
    const acct = await ctx.broker.getAccount();
    const positions = await ctx.broker.getPositions();
    const rs = await buildRiskState(ctx, acct, positions);
    const results: { symbol: string; ok: boolean; error: string | null }[] = [];
    const openTrades = tradesByStatus(mode, ['open', 'closing']);
    for (const p of positions) {
      if (p.side !== 'long') {
        results.push({ symbol: p.symbol, ok: false, error: 'Short position (not opened by app) — close it in the Alpaca app' });
        continue;
      }
      const t = openTrades.find((x) => x.symbol === p.symbol && x.status === 'open');
      if (t) {
        const r2 = await exitTrade(ctx, null, t, 'liquidation requested by user', rs, 'liquidation');
        results.push({ symbol: p.symbol, ok: r2.ok, error: r2.error });
      } else {
        const qty = Math.floor(p.qty);
        if (qty < 1) {
          results.push({ symbol: p.symbol, ok: false, error: 'Fractional position; close it in the Alpaca app' });
          continue;
        }
        await cancelSellOrdersFor(ctx, p.symbol);
        const r2 = await submitTracked(ctx, null, { symbol: p.symbol, side: 'sell', qty, type: 'market', timeInForce: 'day' }, { purpose: 'liquidation', tradeId: null, key: `liq:${p.symbol}:${Date.now()}` });
        results.push({ symbol: p.symbol, ok: r2.status === 'submitted', error: r2.status === 'rejected' || r2.status === 'unknown' ? r2.error : null });
      }
    }
    audit(mode, 'user', 'liquidation', results);
    res.json({ ok: true, results });
  }));

  m.get('/settings', (req, res) => {
    const mode = modeOf(req);
    res.json({ engine: getEngineSettings(mode), bounds: ENGINE_BOUNDS });
  });

  m.put('/settings', (req, res) => {
    const mode = modeOf(req);
    const patch = req.body?.engine ?? {};
    if (patch.autopilot === true) {
      if (getHalt(mode).emergency) return res.status(409).json({ error: 'Release the emergency stop first' });
      if (mode === 'live') {
        requirePassword(req);
        const g = liveOrderGate();
        if (!g.allowed) return res.status(409).json({ error: `Live autopilot locked: ${g.reasons.join('; ')}` });
      }
    }
    const out = setEngineSettings(mode, patch);
    if (!out.ok) return res.status(400).json({ error: out.errors.join('; ') });
    res.json({ ok: true, engine: getEngineSettings(mode) });
  });

  m.get('/performance', (req, res) => {
    const mode = modeOf(req);
    const strategies = loadStrategies(mode).filter((s) => s.status === 'deployed' || s.status === 'retired').map((s) => ({ id: s.id, name: s.name, status: s.status, ...strategyLiveStats(mode, s.id) }));
    const bySymbol = getDb().prepare("SELECT symbol, COUNT(*) n, SUM(realized_pl) pl FROM trades WHERE mode = ? AND status = 'closed' AND realized_pl IS NOT NULL GROUP BY symbol ORDER BY pl DESC").all(mode);
    const reports = getDb().prepare("SELECT * FROM agent_messages WHERE mode = ? AND agent = 'performance' ORDER BY id DESC LIMIT 10").all(mode);
    res.json({ metrics: accountMetrics(mode), strategies, bySymbol, reports, startingBalance: getEngineSettings(mode).startingBalance, lastReport: getSetting(`${mode}.lastPerformanceReport`, null) });
  });

  r.use('/:mode', m);
  return r;
}

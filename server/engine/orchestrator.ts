import { MODES, type Mode } from '../config.js';
import { silverBulletTick, silverStrategies } from './intraday.js';
import type { Bar } from '../broker/types.js';
import { altSeriesFromDb, altStatus, startAltRefresh, combinedScore, overlayBlocks, type AltSeries } from '../data/altdata.js';
import { audit, getDb, getSetting, newId, now, setSetting } from '../db.js';
import { AiBudget, aiAvailable } from '../ai/openai.js';
import type { Account, Position } from '../broker/types.js';
import { post } from '../agents/bus.js';
import { runScout } from '../agents/scout.js';
import { runResearch } from '../agents/research.js';
import { loadStrategies, pendingUserSuggestions, proposeStrategies, setStrategyStatus, USER_CREATOR, type StrategyRow } from '../agents/strategy.js';
import { backtestStrategy } from '../agents/backtest.js';
import { critiqueStrategy, critiqueTrade } from '../agents/critic.js';
import { reviewPositions } from '../agents/portfolio.js';
import { logRisk, logRiskEvent } from '../agents/riskAgent.js';
import { submitTracked, OPEN_LIKE, type OrderRow } from '../agents/execution.js';
import { runPerformanceReview } from '../agents/performance.js';
import { BACKTEST_BASKET, PAIR_SYMBOLS, PARTNER } from '../agents/universe.js';
import { completedBars } from '../agents/scout.js';
import { getContext, type ModeContext } from './context.js';
import { reconcile } from './reconcile.js';
import { recoverSearchRuns } from './search.js';
import { assessAccount, evaluateOrder, sizePosition, type RiskState } from './riskEngine.js';
import {
  getEngineSettings, getLimits, getLiveActivation, getPeakEquity, isHalted, liveOrderGate, setEmergency, setRiskHalt, tradingDayET, updatePeakEquity,
} from './state.js';
import { latestSignal, rsi2Series, TEMPLATES } from './strategies.js';
import { returnCorrelation } from './indicators.js';
import { createTrade, updateTrade } from './trades.js';

export type CycleKind = 'full' | 'monitor' | 'develop' | 'suggest';

const running = new Map<Mode, { id: string; kind: CycleKind; startedAt: string } | null>();

export function runningCycle(mode: Mode) {
  return running.get(mode) ?? null;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

export function snapshotEquity(mode: Mode, a: Account) {
  getDb()
    .prepare('INSERT INTO equity_snapshots(mode, ts, equity, cash, buying_power, long_market_value, last_equity) VALUES (?,?,?,?,?,?,?)')
    .run(mode, now(), a.equity, a.cash, a.buyingPower, a.longMarketValue, a.lastEquity);
  updatePeakEquity(mode, a.equity);
}

/** Verify the account behind the credentials matches the mode. Prevents paper/live key mix-ups. */
export function accountModeCheck(mode: Mode, a: Account): string | null {
  const isPaperAcct = a.accountNumber?.startsWith('PA');
  if (mode === 'paper' && !isPaperAcct) return `Paper credentials returned non-paper account ${a.accountNumber}. Refusing to trade.`;
  if (mode === 'live' && isPaperAcct) return `Live credentials returned a PAPER account (${a.accountNumber}). Refusing to trade.`;
  if (mode === 'live') {
    const v = getLiveActivation().verifiedAccount;
    if (v && v.accountNumber !== a.accountNumber) return `Live account ${a.accountNumber} differs from verified account ${v.accountNumber}.`;
  }
  return null;
}

export async function buildRiskState(ctx: ModeContext, account: Account, positions: Position[]): Promise<RiskState> {
  const mode = ctx.mode;
  const open = await ctx.broker.getOrders('open');
  const local = getDb().prepare("SELECT o.client_order_id, t.planned_entry FROM orders o LEFT JOIN trades t ON t.id = o.trade_id WHERE o.mode = ? AND o.purpose = 'entry'").all(mode) as { client_order_id: string; planned_entry: number | null }[];
  const planned = new Map(local.map((r) => [r.client_order_id, r.planned_entry]));
  let openBuyNotional = 0;
  const syms = new Set<string>();
  for (const o of open) {
    if (o.side !== 'buy' || !OPEN_LIKE(o.status)) continue;
    const px = o.limitPrice ?? planned.get(o.clientOrderId) ?? positions.find((p) => p.symbol === o.symbol)?.currentPrice ?? 0;
    openBuyNotional += (o.qty - o.filledQty) * px;
    syms.add(o.symbol);
  }
  // Local orders not yet confirmed at the broker also block duplicates.
  for (const r of getDb().prepare("SELECT symbol FROM orders WHERE mode = ? AND side = 'buy' AND status = 'pending_submit'").all(mode) as { symbol: string }[]) syms.add(r.symbol);
  const today = tradingDayET();
  const entries = (getDb().prepare("SELECT created_at, status FROM orders WHERE mode = ? AND purpose = 'entry'").all(mode) as { created_at: string; status: string }[])
    .filter((r) => r.status !== 'submit_failed' && tradingDayET(new Date(r.created_at)) === today).length;
  const h = isHalted(mode);
  return { mode, account, positions, openBuyOrderNotional: openBuyNotional, openOrderSymbols: [...syms], entriesToday: entries, halted: h.halted, haltReasons: h.reasons, peakEquity: getPeakEquity(mode) };
}

export async function runCycle(mode: Mode, kind: CycleKind, trigger: 'schedule' | 'manual' = 'schedule'): Promise<{ ok: boolean; cycleId?: string; error?: string; summary?: string }> {
  const ctx = getContext(mode);
  if (!ctx) return { ok: false, error: `Alpaca ${mode} credentials are not configured` };
  if (running.get(mode)) return { ok: false, error: `A ${running.get(mode)!.kind} cycle is already running for ${mode}` };
  const cycleId = newId(`cyc_${mode[0]}`);
  running.set(mode, { id: cycleId, kind, startedAt: now() });
  const db = getDb();
  db.prepare('INSERT INTO cycles(id, mode, kind, started_at, status) VALUES (?,?,?,?,?)').run(cycleId, mode, kind, now(), 'running');
  const eng = getEngineSettings(mode);
  const budget = new AiBudget(eng.maxAiCallsPerCycle);
  const summary: string[] = [];
  try {
    post(mode, cycleId, 'system', 'observation', `Started ${kind} cycle (${trigger})${aiAvailable() ? '' : ' — AI unavailable, agents use rule-based fallbacks'}`);
    const account = await ctx.broker.getAccount();
    const modeErr = accountModeCheck(mode, account);
    if (modeErr) {
      setEmergency(mode, true, modeErr, 'system');
      throw new Error(modeErr);
    }
    snapshotEquity(mode, account);
    const clock = await ctx.broker.getClock();

    const rec = await reconcile(ctx, cycleId);
    summary.push(`reconciled ${rec.updated} record(s)`);

    // ---- Account-level risk assessment (deterministic) ----
    const limits = getLimits(mode);
    const acct = assessAccount(account, getPeakEquity(mode), limits);
    if (acct.dailyLossBreached) {
      setRiskHalt(mode, 'daily_loss', `Daily loss ${acct.dailyLossPct.toFixed(2)}% reached limit ${limits.maxDailyLossPct}%`);
      logRiskEvent(mode, 'daily_loss_breach', acct);
      post(mode, cycleId, 'risk', 'decision', `Daily loss limit breached (${acct.dailyLossPct.toFixed(2)}%). New orders halted for today. Existing positions keep their stops.`, acct);
    }
    if (acct.drawdownBreached) {
      setRiskHalt(mode, 'drawdown', `Drawdown ${acct.drawdownPct.toFixed(2)}% reached limit ${limits.maxDrawdownPct}%`);
      logRiskEvent(mode, 'drawdown_breach', acct);
      post(mode, cycleId, 'risk', 'decision', `Max drawdown breached (${acct.drawdownPct.toFixed(2)}%). New orders halted until you review and reset.`, acct);
    }
    if (acct.marginInUse) post(mode, cycleId, 'risk', 'warning', 'Account cash is negative (margin in use). The app never uses margin; new entries are blocked by the cash check.', acct);
    if (acct.shortPositions) post(mode, cycleId, 'risk', 'warning', 'Short positions detected at broker. The app never shorts; these were not opened by the app.', acct);
    if (acct.exposureBreached) post(mode, cycleId, 'risk', 'warning', `Exposure ${acct.exposurePct.toFixed(1)}% exceeds limit ${limits.maxExposurePct}%; no new entries.`, acct);

    let riskState = await buildRiskState(ctx, account, rec.positions);

    // ---- Manage existing positions ----
    const pm = await reviewPositions(ctx, cycleId, riskState, { aiReview: kind === 'full', budget, marketOpen: clock.isOpen });
    summary.push(`reviewed ${pm.reviewed} position(s), ${pm.exits} exit(s)`);

    // ---- Strategy development ----
    const deployed = loadStrategies(mode, 'deployed');
    const lastDev = getSetting<string | null>(`${mode}.lastDevelopAt`, null);
    const devDue = !lastDev || Date.now() - Date.parse(lastDev) > eng.strategyRefreshHours * 3600_000;
    if (kind === 'develop' || (kind === 'full' && eng.labAutoRun && deployed.length < eng.targetDeployedStrategies && devDue)) {
      const d = await developStrategies(ctx, cycleId, budget, { forceRetest: kind === 'develop' && trigger === 'manual' });
      summary.push(`strategy lab: ${d.retested ? `${d.retested} re-tested, ${d.retired} retired, ` : ''}${d.tested} tested, ${d.deployed} deployed`);
    } else if (pendingUserSuggestions(mode).length) {
      const d = await testUserSuggestions(ctx, cycleId, budget);
      summary.push(`your suggestions: ${d.tested} tested, ${d.deployed} deployed`);
    }

    // ---- New entries ----
    if (kind === 'full') {
      const entries = await seekEntries(ctx, cycleId, clock.isOpen, budget, riskState);
      summary.push(entries);
      riskState = await buildRiskState(ctx, await ctx.broker.getAccount(), await ctx.broker.getPositions());
    }

    const perf = await runPerformanceReview(mode, cycleId, budget, { report: kind === 'full' || kind === 'develop' });
    if (perf.retired.length) summary.push(`retired ${perf.retired.length} strateg(ies)`);
    if (budget.used) summary.push(`${budget.used} AI call(s)`);

    db.prepare('UPDATE cycles SET finished_at = ?, status = ?, summary = ? WHERE id = ?').run(now(), 'completed', summary.join('; '), cycleId);
    setSetting(`${mode}.last_${kind}_at`, now());
    post(mode, cycleId, 'system', 'report', `Cycle complete: ${summary.join('; ')}`);
    return { ok: true, cycleId, summary: summary.join('; ') };
  } catch (e) {
    const msg = (e as Error).message;
    db.prepare('UPDATE cycles SET finished_at = ?, status = ?, error = ?, summary = ? WHERE id = ?').run(now(), 'failed', msg, summary.join('; '), cycleId);
    post(mode, cycleId, 'system', 'error', `Cycle failed: ${msg}`);
    setSetting(`${mode}.last_${kind}_at`, now()); // avoid hammering a failing service; retry on next interval
    return { ok: false, cycleId, error: msg };
  } finally {
    running.set(mode, null);
  }
}

/** Deployed strategies are re-tested on fresh data at least this often. */
export const RETEST_DAYS = 7;
export function retestDue(mode: Mode) {
  return since(getSetting<string | null>(`${mode}.lastRetestAt`, null)) >= RETEST_DAYS * 86_400_000;
}

async function labData(ctx: ModeContext) {
  const eng = getEngineSettings(ctx.mode);
  const start = new Date(Date.now() - (eng.backtestYears + 1) * 365 * 86_400_000);
  const raw = await ctx.data.getDailyBars([...new Set([...BACKTEST_BASKET, ...PAIR_SYMBOLS])], start);
  const bars = Object.fromEntries(Object.entries(raw).map(([s, b]) => [s, completedBars(b)]));
  const costs = { slippageBps: eng.slippageBps, commissionPerShare: eng.commissionPerShare, secFeeRate: 0.0000278 };
  return { bars, costs };
}

/** Backtest + critique each strategy; deploy qualifying ones while slots remain. */
async function testAndDeploy(ctx: ModeContext, cycleId: string, budget: AiBudget, list: StrategyRow[], lab: Awaited<ReturnType<typeof labData>>, slots: number) {
  const mode = ctx.mode;
  let deployedNow = 0;
  for (const s of list) {
    const mine = s.created_by === USER_CREATOR;
    setStrategyStatus(mode, s.id, 'testing', 'backtesting');
    const { id, result } = backtestStrategy(mode, cycleId, s, lab.bars, lab.costs);
    const verdict = await critiqueStrategy(mode, cycleId, s, result, budget);
    if (verdict.approve && deployedNow < slots) {
      setStrategyStatus(mode, s.id, 'deployed', `Qualified out-of-sample; critic: ${verdict.reasons.join('; ') || 'no objections'}`, { backtestId: id });
      deployedNow++;
      audit(mode, 'strategy-lab', 'strategy_deployed', { strategyId: s.id, backtestId: id, suggestedByUser: mine });
    } else {
      const why = verdict.approve
        ? `Qualified, but all ${getEngineSettings(mode).targetDeployedStrategies} deployment slots are full${mine ? ' (retire a deployed strategy or raise the target in Settings, then suggest it again)' : ''}`
        : verdict.reasons.join('; ');
      setStrategyStatus(mode, s.id, 'rejected', why, { backtestId: id });
    }
  }
  return deployedNow;
}

async function testUserSuggestions(ctx: ModeContext, cycleId: string, budget: AiBudget) {
  const list = pendingUserSuggestions(ctx.mode);
  if (!list.length) return { tested: 0, deployed: 0 };
  post(ctx.mode, cycleId, 'backtest', 'observation', `Testing ${list.length} strategy idea(s) you suggested`);
  const slots = Math.max(0, getEngineSettings(ctx.mode).targetDeployedStrategies - loadStrategies(ctx.mode, 'deployed').length);
  const deployed = await testAndDeploy(ctx, cycleId, budget, list, await labData(ctx), slots);
  return { tested: list.length, deployed };
}

async function developStrategies(ctx: ModeContext, cycleId: string, budget: AiBudget, opts: { forceRetest?: boolean } = {}) {
  const mode = ctx.mode;
  const eng = getEngineSettings(mode);
  setSetting(`${mode}.lastDevelopAt`, now());
  const lab = await labData(ctx);
  const { bars, costs } = lab;

  // ---- Weekly re-test: deployed strategies must keep passing on the latest data ----
  let retested = 0;
  let retired = 0;
  // Search finalists are excluded: re-testing them on recent data would be retuning after the holdout.
  const current = loadStrategies(mode, 'deployed').filter((s) => s.created_by !== 'strategy-search');
  if (current.length && (opts.forceRetest || retestDue(mode))) {
    setSetting(`${mode}.lastRetestAt`, now());
    for (const s of current) {
      const { id, result } = backtestStrategy(mode, cycleId, s, bars, costs);
      retested++;
      const fails = [...result.reasons, ...result.overfitWarnings];
      if (fails.length) {
        setStrategyStatus(mode, s.id, 'retired', `Failed weekly re-test on fresh data: ${fails.join('; ')}`, { backtestId: id });
        post(mode, cycleId, 'critic', 'rejection', `Retired "${s.name}": it no longer passes on fresh data (${fails.join('; ')}). Open positions keep their stops and exit normally.`, { strategyId: s.id, reasons: fails });
        audit(mode, 'strategy-lab', 'strategy_retired_retest', { strategyId: s.id, backtestId: id, reasons: fails });
        retired++;
      } else {
        post(mode, cycleId, 'critic', 'approval', `"${s.name}" still passes on fresh data (out-of-sample PF ${result.outSample.profitFactor.toFixed(2)}, ${result.outSample.trades} trades). Stays deployed.`, { strategyId: s.id });
        getDb().prepare('UPDATE strategies SET backtest_id = ? WHERE id = ? AND mode = ?').run(id, s.id, mode);
      }
    }
  }

  // With auto-run off, a scheduled lab cycle only re-tests (and tests your suggestions).
  if (!eng.labAutoRun && !opts.forceRetest) {
    const u = await testUserSuggestions(ctx, cycleId, budget);
    return { retested, retired, tested: u.tested, deployed: u.deployed };
  }
  // ---- New ideas: fill free slots; when full, still test a couple as a check on the lab ----
  const deployed = loadStrategies(mode, 'deployed');
  const slots = Math.max(0, eng.targetDeployedStrategies - deployed.length);
  // Ideas you suggested are tested first, then the Strategy agent's own proposals.
  const proposals = [...pendingUserSuggestions(mode), ...(await proposeStrategies(mode, cycleId, Math.max(2, Math.min(4, slots + 1)), budget))];
  if (!proposals.length) return { retested, retired, tested: 0, deployed: 0 };
  const deployedNow = await testAndDeploy(ctx, cycleId, budget, proposals, lab, slots);
  return { retested, retired, tested: proposals.length, deployed: deployedNow };
}

async function seekEntries(ctx: ModeContext, cycleId: string, marketOpen: boolean, budget: AiBudget, riskState: RiskState): Promise<string> {
  const mode = ctx.mode;
  const eng = getEngineSettings(mode);
  const limits = getLimits(mode);
  // The scan always runs (it is read-only), so market conditions stay current even when closed.
  const scan = await runScout(ctx, cycleId, limits, riskState.positions.map((p) => p.symbol));
  const strategies = loadStrategies(mode, 'deployed');
  if (!marketOpen) {
    post(mode, cycleId, 'portfolio', 'observation', 'Market closed: no new entries this cycle');
    return 'market closed, no entries';
  }
  if (riskState.halted) {
    post(mode, cycleId, 'risk', 'rejection', `New entries blocked: ${riskState.haltReasons.join('; ')}`);
    return 'halted, no entries';
  }
  if (mode === 'live') {
    const gate = liveOrderGate();
    if (!gate.allowed) {
      post(mode, cycleId, 'risk', 'rejection', `Live entries locked: ${gate.reasons.join('; ')}`);
      return 'live locked, no entries';
    }
  }
  if (!strategies.length) {
    post(mode, cycleId, 'portfolio', 'observation', 'No deployed strategies have passed out-of-sample testing yet; no entries. The strategy lab keeps searching.');
    return 'no deployed strategies';
  }
  if (eng.maxNewTradesPerCycle === 0) return 'maxNewTradesPerCycle = 0';
  if (scan.regime.label === 'risk_off') {
    post(mode, cycleId, 'portfolio', 'decision', 'Market regime is risk-off: standing aside from new entries.', scan.regime);
    return 'risk-off regime, no entries';
  }
  const held = new Set([...riskState.positions.map((p) => p.symbol), ...riskState.openOrderSymbols]);
  const signals: { symbol: string; strategyId: string; atr: number; score: number; ranking: 'rsi2' | 'combined' }[] = [];
  const skippedByData: string[] = [];
  const altCache = new Map<string, AltSeries>();
  const altFor = (sym: string, bars: Bar[]) => {
    if (!altCache.has(sym)) altCache.set(sym, altSeriesFromDb(sym, bars));
    return altCache.get(sym)!;
  };
  // Every candidate that passed the scout's price/liquidity filters is checked.
  for (const c of scan.candidates) {
    if (held.has(c.symbol)) continue;
    for (const s of strategies) {
      const tu = TEMPLATES[s.template]?.universe;
      if (tu && !tu.includes(c.symbol)) continue;
      const bars = scan.bars[c.symbol];
      const usesAlt = Boolean(TEMPLATES[s.template]?.needsAlt || s.overlay);
      const alt = usesAlt && bars?.length ? altFor(c.symbol, bars) : undefined;
      const sig = latestSignal(s.template, s.params, bars, PARTNER[c.symbol] ? scan.bars[PARTNER[c.symbol]] : undefined, alt);
      if (sig.signal && sig.atr) {
        // Same research-data filters the strategy was tested with.
        const blocked = overlayBlocks(s.overlay, alt, bars.length - 1);
        if (blocked) {
          skippedByData.push(`${c.symbol} (${blocked})`);
          continue;
        }
        signals.push({ symbol: c.symbol, strategyId: s.id, atr: sig.atr, score: c.score, ranking: s.overlay?.ranking ?? 'rsi2' });
        break; // one strategy per symbol
      }
    }
  }
  if (skippedByData.length) post(mode, cycleId, 'risk', 'observation', `Skipped by research-data filters: ${skippedByData.join(', ')}`);
  // More signals than room: the most oversold (lowest RSI(2)) go first, or, for strategies tested
  // with the combined score, the highest score first. Same rules as the search backtest.
  const rankOf = (sig: (typeof signals)[number]) => {
    const bars = scan.bars[sig.symbol] ?? [];
    const r2 = rsi2Series(bars).at(-1) ?? null;
    if (sig.ranking !== 'combined') return r2 ?? 101;
    const a = altFor(sig.symbol, bars);
    const i = bars.length - 1;
    return -combinedScore({ rsi2: r2, buyers30: a.buyers30[i] ?? 0, qualityOk: a.qualityOk[i] ?? null, shortPct: a.shortPct[i] ?? null }).total;
  };
  signals.sort((a, b) => rankOf(a) - rankOf(b));
  post(mode, cycleId, 'strategy', 'observation', signals.length ? `Entry signals today (best ranked first): ${signals.map((s) => s.symbol).join(', ')}` : 'No deployed strategy signals an entry on the latest completed bar.', { signals });
  if (!signals.length) return 'no signals';

  // Diversification: skip signals that move almost in lockstep with what we already hold
  // (checked before research, so it also saves AI calls).
  const heldBars = riskState.positions.map((p) => ({ symbol: p.symbol, bars: scan.bars[p.symbol] })).filter((h) => h.bars?.length);
  const diversified: typeof signals = [];
  for (const sig of signals) {
    const peers = [...heldBars, ...diversified.map((d) => ({ symbol: d.symbol, bars: scan.bars[d.symbol] }))];
    const clash = peers
      .map((h) => ({ symbol: h.symbol, corr: returnCorrelation(scan.bars[sig.symbol], h.bars) }))
      .find((x) => x.corr !== null && x.corr > eng.maxCorrelation);
    if (clash) {
      post(mode, cycleId, 'portfolio', 'rejection', `${sig.symbol}: skipped, ${(clash.corr! * 100).toFixed(0)}% correlated with ${clash.symbol} (limit ${(eng.maxCorrelation * 100).toFixed(0)}%). Avoids doubling up on the same bet.`, { clash }, { symbol: sig.symbol });
      continue;
    }
    diversified.push(sig);
  }
  if (!diversified.length) return `${signals.length} signal(s), all too correlated with holdings`;
  const top = diversified.slice(0, eng.maxCandidatesResearched);
  let snaps: Awaited<ReturnType<typeof ctx.data.getSnapshots>> = {};
  try {
    snaps = await ctx.data.getSnapshots(top.map((s) => s.symbol));
  } catch (e) {
    post(mode, cycleId, 'execution', 'error', `Real-time prices unavailable: ${(e as Error).message}. No entries.`);
    return 'prices unavailable';
  }
  let placed = 0;
  for (const sig of top) {
    if (placed >= eng.maxNewTradesPerCycle) break;
    const strategy = strategies.find((s) => s.id === sig.strategyId)!;
    const feats = scan.features[sig.symbol];
    const snap = snaps[sig.symbol];
    if (!snap?.price) {
      post(mode, cycleId, 'execution', 'warning', `${sig.symbol}: no current price available; skipped`, {}, { symbol: sig.symbol });
      continue;
    }
    const price = snap.price;
    const stop = round2(price - strategy.params.stopAtr * sig.atr);
    const target = round2(price + strategy.params.targetAtr * sig.atr);
    const research = await runResearch(ctx, cycleId, sig.symbol, feats, scan.regime, [strategy.name], budget);
    const verdict = await critiqueTrade(mode, cycleId, { symbol: sig.symbol, strategy, features: feats, research: research.note, regime: scan.regime, stop, target, price }, budget);
    if (!verdict.approve) continue;
    const asset = await ctx.broker.getAsset(sig.symbol);
    const exposure = riskState.positions.reduce((a, p) => a + Math.abs(p.marketValue), 0) + riskState.openBuyOrderNotional;
    const size = sizePosition({ equity: riskState.account.equity, cash: riskState.account.cash - riskState.openBuyOrderNotional, currentExposure: exposure, price, stop, confidenceScale: verdict.confidenceScale }, limits);
    post(mode, cycleId, 'portfolio', 'decision', `${sig.symbol}: size ${size.qty} sh @ ~$${price.toFixed(2)} (${size.reason}); stop $${stop}, target $${target}`, { size, price, stop, target }, { symbol: sig.symbol });
    if (size.qty < 1) continue;
    const decision = evaluateOrder({
      mode, symbol: sig.symbol, side: 'buy', qty: size.qty, price, stopPrice: stop, assetClass: asset?.class, tradable: asset ? asset.tradable && asset.status === 'active' : false,
      avgDollarVolume: feats.avgDollarVolume20, purpose: 'entry',
    }, riskState, limits);
    logRisk(mode, cycleId, sig.symbol, decision, 'entry');
    if (!decision.approved) continue;
    const reasoning = [
      `Strategy: ${strategy.name} (${strategy.template})`,
      `Scout score ${sig.score}`,
      `Research (${research.note.source}): ${research.note.summary}`,
      `Critic (${verdict.source}): ${verdict.reasons.join('; ') || 'no objections'}`,
      `Sizing: ${size.reason}, scale ${(verdict.confidenceScale * 100).toFixed(0)}%`,
    ].join('\n');
    const tradeId = createTrade({ mode, symbol: sig.symbol, strategyId: strategy.id, qty: size.qty, plannedEntry: price, stop, target, maxHoldDays: strategy.params.maxHoldDays, reasoning, researchId: research.id, cycleId });
    const res = await submitTracked(ctx, cycleId, { symbol: sig.symbol, side: 'buy', qty: size.qty, type: 'market', timeInForce: 'gtc', bracket: { stopLoss: stop, takeProfit: target } }, { purpose: 'entry', tradeId, key: `${tradeId}:entry` });
    if (res.status === 'rejected') {
      updateTrade(mode, tradeId, { status: 'cancelled', exit_reason: `entry rejected: ${res.error}` });
      continue;
    }
    placed++;
    riskState.openBuyOrderNotional += size.qty * price;
    riskState.openOrderSymbols.push(sig.symbol);
    riskState.entriesToday++;
  }
  return `${signals.length} signal(s), ${placed} order(s) placed`;
}

/* ---------------- Scheduler ---------------- */

let timer: NodeJS.Timeout | null = null;
const clockCache = new Map<Mode, { at: number; open: boolean }>();

async function marketOpen(mode: Mode): Promise<boolean | null> {
  const c = clockCache.get(mode);
  if (c && Date.now() - c.at < 60_000) return c.open;
  const ctx = getContext(mode);
  if (!ctx) return null;
  try {
    const clk = await ctx.broker.getClock();
    clockCache.set(mode, { at: Date.now(), open: clk.isOpen });
    return clk.isOpen;
  } catch {
    return null;
  }
}

const since = (iso: string | null) => (iso ? Date.now() - Date.parse(iso) : Infinity);

export async function schedulerTick() {
  for (const mode of MODES) {
    const eng = getEngineSettings(mode);
    // Silver Bullet runs every minute while the market is open. With autopilot off it places no
    // new entries, but still cancels unfilled entries at 11:00 and closes its own positions at
    // 15:55: that end-of-day exit is part of the strategy, and the protective orders stay until then.
    if (getContext(mode) && silverStrategies(mode).length && (await marketOpen(mode))) {
      void silverBulletTick(mode, Date.now(), eng.autopilot).catch((e) => post(mode, null, 'system', 'error', `Silver Bullet loop failed: ${(e as Error).message}`));
    }
    if (!eng.autopilot || !getContext(mode) || running.get(mode)) continue;
    const open = await marketOpen(mode);
    if (open === null) continue;
    const lastFull = getSetting<string | null>(`${mode}.last_full_at`, null);
    const lastMon = getSetting<string | null>(`${mode}.last_monitor_at`, null);
    const lastDev = getSetting<string | null>(`${mode}.lastDevelopAt`, null);
    const deployedList = loadStrategies(mode, 'deployed');
    const deployed = deployedList.length;
    const labDeployed = deployedList.filter((s) => s.created_by !== 'strategy-search').length;
    // Keep research data fresh (once a day, outside market hours) when a strategy uses it.
    if (!open && deployedList.some((s) => TEMPLATES[s.template]?.needsAlt || s.overlay)) {
      const st = altStatus();
      if (!st.running && since(st.lastRefreshAt) >= 20 * 3600_000) startAltRefresh();
    }
    if (open && since(lastFull) >= eng.scanIntervalMin * 60_000) {
      void runCycle(mode, 'full');
    } else if (pendingUserSuggestions(mode).length) {
      void runCycle(mode, 'suggest');
    } else if (!open && ((eng.labAutoRun && deployed < eng.targetDeployedStrategies && since(lastDev) >= eng.strategyRefreshHours * 3600_000) || (labDeployed > 0 && retestDue(mode)))) {
      void runCycle(mode, 'develop');
    } else if (since(lastMon) >= (open ? eng.monitorIntervalMin : 60) * 60_000 && since(lastFull) >= eng.monitorIntervalMin * 60_000) {
      void runCycle(mode, 'monitor');
    }
  }
}

export function startScheduler() {
  // Safe recovery: any cycle that was running when the process died is marked interrupted.
  const r = getDb().prepare("UPDATE cycles SET status = 'interrupted', finished_at = ? WHERE status = 'running'").run(now());
  if (r.changes) audit(null, 'system', 'recovered_interrupted_cycles', { count: r.changes });
  audit(null, 'system', 'server_started', {});
  recoverSearchRuns();
  if (timer) clearInterval(timer);
  timer = setInterval(() => void schedulerTick().catch(() => undefined), 60_000);
  // First pass shortly after boot reconciles anything that changed while we were down.
  setTimeout(() => {
    for (const mode of MODES) if (getContext(mode) && getEngineSettings(mode).autopilot) void runCycle(mode, 'monitor', 'schedule');
  }, 5_000);
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function lastOrders(mode: Mode, limit = 100) {
  return getDb().prepare('SELECT * FROM orders WHERE mode = ? ORDER BY id DESC LIMIT ?').all(mode, limit) as OrderRow[];
}

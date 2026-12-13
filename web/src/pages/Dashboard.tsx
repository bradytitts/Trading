import { useState } from 'react';
import { api } from '../api';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, DataLabel, ErrorBox, Meter, RunCycleButtons, Stat, ConfirmAction } from '../components/ui';
import { LineChart } from '../components/LineChart';
import { ago, pct, signedUsd, tone, usd, num } from '../format';
import { Feed, MoreLink, RegimeBadge, type AgentMsg } from './shared';

export default function Dashboard() {
  const { mode, status, reloadStatus } = useApp();
  const [period, setPeriod] = useState('1M');
  const [liveConfirm, setLiveConfirm] = useState(false);
  const ms = status?.modes[mode];
  const configured = ms?.configured;
  const acct = usePoll<any>(configured ? `/${mode}/account` : null, 15_000);
  const hist = usePoll<any>(configured ? `/${mode}/portfolio-history?period=${period}` : null, 60_000);
  const feed = usePoll<{ messages: AgentMsg[] }>(`/${mode}/agents/messages?limit=12`, 8_000);
  const strategies = usePoll<{ strategies: any[] }>(`/${mode}/strategies`, 60_000);
  const scan = usePoll<{ scan: any }>(`/${mode}/scans/latest`, 60_000);
  const risk = usePoll<any>(`/${mode}/risk`, 20_000);
  const health = usePoll<any>('/health', 20_000);

  const a = acct.data?.account;
  const d = acct.data?.derived;
  const h = hist.data?.history;
  const points = h ? h.timestamps.map((t: string, i: number) => ({ t, v: h.equity[i] })).filter((p: any) => p.v !== null && p.v > 0) : [];
  const deployed = (strategies.data?.strategies ?? []).filter((s) => s.status === 'deployed');
  const L = risk.data?.limits;
  const as = risk.data?.assessment;

  const toggleAutopilot = async (on: boolean, password?: string) => {
    await api(`/${mode}/settings`, { method: 'PUT', body: { engine: { autopilot: on }, password } });
    reloadStatus();
  };

  return (
    <>
      <Card
        title={<span className="row">Autopilot <Badge kind={ms?.engine.autopilot ? 'ok' : ''}>{ms?.engine.autopilot ? 'ON' : 'OFF'}</Badge>{ms?.running && <Badge kind="running">running {ms.running.kind} cycle…</Badge>}</span>}
        right={
          ms?.engine.autopilot ? (
            <button className="btn sm" onClick={() => toggleAutopilot(false)}>Turn off</button>
          ) : (
            <button className="btn sm primary" disabled={!configured || ms?.halt.emergency} onClick={() => (mode === 'live' ? setLiveConfirm(true) : toggleAutopilot(true).catch((e) => alert(e.message)))}>Turn on</button>
          )
        }
      >
        <div className="stack small">
          <div className="muted">
            {ms?.engine.autopilot
              ? `Agents scan every ${ms.engine.scanIntervalMin} min while the market is open and check positions every ${ms.engine.monitorIntervalMin} min.`
              : 'Autopilot is off: no automatic scanning or trading in this mode.'}
            {' '}Last cycle: {ms?.lastCycle ? `${ms.lastCycle.kind} ${ms.lastCycle.status} ${ago(ms.lastCycle.started_at)}` : 'none yet'}.
          </div>
          {ms?.lastCycle?.summary && <div className="muted">{ms.lastCycle.summary}</div>}
          {ms?.lastCycle?.error && <ErrorBox error={ms.lastCycle.error} />}
          {ms?.halt.emergency && <div className="error-box">Emergency stop is active ({ms.halt.emergencyReason}). Release it on the Risk page.</div>}
          {ms?.halt.riskHalt && <div className="warn-box">Risk halt: {ms.halt.riskHalt.reason}</div>}
          {mode === 'live' && status && !status.live.gate.allowed && <div className="warn-box">Live orders are locked: {status.live.gate.reasons.join(' · ')}</div>}
          {configured && <RunCycleButtons mode={mode} onStarted={reloadStatus} />}
        </div>
      </Card>

      <ErrorBox error={acct.error} />
      {acct.data?.modeError && <div className="error-box">{acct.data.modeError}</div>}
      {d?.startingBalanceMismatch && (
        <div className="warn-box">
          Your Alpaca paper account equity ({usd(a.equity)}) is far from the configured starting balance ({usd(d.startingBalance)}). To simulate with {usd(d.startingBalance)}, reset your paper account to that amount in the Alpaca dashboard (see Settings → Setup).
        </div>
      )}
      <div className="stats">
        <Stat label="Portfolio value" value={usd(a?.equity)} sub={a ? `Cash ${usd(a.cash)}` : configured ? '…' : 'not connected'} />
        <Stat label="Buying power" value={usd(a?.buyingPower)} sub={a ? `Multiplier ${a.multiplier}× (app uses cash only)` : undefined} />
        <Stat label="Today P&L" value={signedUsd(d?.dailyPl)} sub={pct(d?.dailyPlPct)} toneClass={tone(d?.dailyPl)} />
        <Stat label="Total P&L" value={signedUsd(d?.totalPl)} sub={d ? `${pct(d.totalPlPct)} vs ${usd(d.startingBalance, 0)} start` : undefined} toneClass={tone(d?.totalPl)} />
        <Stat label="Unrealized P&L" value={signedUsd(d?.unrealizedPl)} sub={`${acct.data?.positions?.length ?? 0} positions`} toneClass={tone(d?.unrealizedPl)} />
        <Stat label="Market" value={acct.data ? (acct.data.clock.isOpen ? 'Open' : 'Closed') : '—'} sub={acct.data ? (acct.data.clock.isOpen ? `closes ${new Date(acct.data.clock.nextClose).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : `opens ${new Date(acct.data.clock.nextOpen).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`) : undefined} />
      </div>

      <Card
        title="Equity"
        right={
          <div className="seg">
            {['1D', '1W', '1M', '3M', '1A'].map((p) => (
              <button key={p} className={period === p ? 'on' : ''} onClick={() => setPeriod(p)}>{p}</button>
            ))}
          </div>
        }
      >
        {hist.error ? <ErrorBox error={hist.error} /> : <LineChart series={[{ points, color: mode === 'live' ? '#ff8a8a' : '#5b9cff', label: 'Equity' }]} format={(v) => usd(v, 0)} baseline={h?.baseValue || undefined} />}
        <DataLabel>Source: Alpaca portfolio history for your {mode} account. Dashed line = period starting value.</DataLabel>
      </Card>

      <div className="grid">
        <Card title="Open positions" right={<MoreLink to="/portfolio" />}>
          {!acct.data?.positions?.length ? (
            <div className="empty">{configured ? 'No open positions.' : 'Not connected.'}</div>
          ) : (
            <div className="list">
              {acct.data.positions.map((p: any) => (
                <div className="li" key={p.symbol}>
                  <div className="sym">{p.symbol}</div>
                  <div className="grow small muted">{num(p.qty, 4)} sh @ {usd(p.avgEntryPrice)} → {usd(p.currentPrice)}</div>
                  <div className={`num ${tone(p.unrealizedPl)}`} style={{ textAlign: 'right' }}>{signedUsd(p.unrealizedPl)}<div className="small">{pct(p.unrealizedPlpc * 100)}</div></div>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Risk exposure" right={<MoreLink to="/risk" children="Limits →" />}>
          {L && (
            <>
              <Meter label="Total exposure" value={as?.exposurePct} max={L.maxExposurePct} />
              <Meter label="Today's loss" value={as?.dailyLossPct} max={L.maxDailyLossPct} />
              <Meter label="Drawdown from peak" value={as?.drawdownPct} max={L.maxDrawdownPct} />
              <div className="muted small">Max {L.maxPositionPct}% per position · no margin, shorts, options or stocks under ${L.minPrice}</div>
            </>
          )}
          {risk.data?.accountError && <ErrorBox error={risk.data.accountError} />}
        </Card>
      </div>

      <div className="grid">
        <Card title="AI agent activity" right={<MoreLink to="/agents" />}>
          <Feed messages={feed.data?.messages ?? []} compact />
        </Card>
        <div className="stack" style={{ gap: 14 }}>
          <Card title="Market conditions" right={<MoreLink to="/scanner" children="Scanner →" />}>
            {scan.data?.scan ? (
              <div className="stack small">
                <div className="row">Regime: <RegimeBadge label={scan.data.scan.regime?.label} /> <span className="muted">scanned {ago(scan.data.scan.ts)}</span></div>
                <dl className="kv">
                  <dt>SPY above 200-day avg</dt><dd>{scan.data.scan.regime?.spyAbove200 === null ? 'n/a' : scan.data.scan.regime?.spyAbove200 ? 'Yes' : 'No'}</dd>
                  <dt>Breadth (above 50-day)</dt><dd>{pct(scan.data.scan.regime?.breadthAbove50Pct, 0, false)}</dd>
                  <dt>SPY volatility (ann.)</dt><dd>{pct(scan.data.scan.regime?.spyVolAnnualPct, 1, false)}</dd>
                  <dt>Top opportunities</dt><dd>{(scan.data.scan.candidates ?? []).slice(0, 5).map((c: any) => c.symbol).join(', ') || '—'}</dd>
                </dl>
                <DataLabel>Daily bars, SIP consolidated feed, ≥15 min delayed. Regime as of {scan.data.scan.regime?.asOf?.slice(0, 10) ?? 'n/a'}.</DataLabel>
              </div>
            ) : (
              <div className="empty">No scan yet. A full cycle runs the Scout.</div>
            )}
          </Card>
          <Card title={`Active strategies (${deployed.length})`} right={<MoreLink to="/strategies" />}>
            {!deployed.length ? (
              <div className="empty">No strategy has passed out-of-sample testing yet, so the system will not open trades. The strategy lab keeps testing ideas.</div>
            ) : (
              <div className="list">
                {deployed.map((s) => (
                  <div className="li" key={s.id}>
                    <div className="grow"><b>{s.name}</b><div className="muted small">{s.templateName} · backtest OOS PF {num(s.backtest?.outSample?.profitFactor)}</div></div>
                    <div className="num small" style={{ textAlign: 'right' }}>{s.live.trades} live trades<div className={tone(s.live.totalPl)}>{signedUsd(s.live.totalPl)}</div></div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>

      <Card title="System health">
        <div className="list">
          {(health.data?.services ?? []).length === 0 && <div className="empty">No external calls made yet.</div>}
          {(health.data?.services ?? []).map((s: any) => (
            <div className="li" key={s.service}>
              <div className="grow"><b>{s.service}</b>{s.lastError && !s.ok && <div className="small neg">{s.lastError}</div>}</div>
              <div className="small muted" style={{ textAlign: 'right' }}>
                <Badge kind={s.ok ? 'ok' : s.ok === false ? 'bad' : ''}>{s.ok ? 'OK' : s.ok === false ? 'ERROR' : '—'}</Badge>
                <div>{s.latencyMs ?? '—'} ms · {ago(s.lastOkAt)}</div>
              </div>
            </div>
          ))}
          <div className="li"><div className="grow"><b>database</b></div><Badge kind={health.data?.database ? 'ok' : 'bad'}>{health.data?.database ? 'OK' : 'ERROR'}</Badge></div>
        </div>
      </Card>

      {liveConfirm && (
        <ConfirmAction
          title="Turn on LIVE autopilot"
          description="The AI agents will research, buy and sell stocks with REAL MONEY in your live Alpaca account, within your live risk limits, without asking you before each trade."
          buttonLabel="Start live autopilot"
          run={(password) => toggleAutopilot(true, password)}
          onClose={() => setLiveConfirm(false)}
        />
      )}
    </>
  );
}

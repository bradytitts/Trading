import { useEffect, useState } from 'react';
import { api, setToken } from '../api';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, ConfirmAction, ErrorBox } from '../components/ui';
import { time, usd } from '../format';

function Check({ ok, children }: { ok: boolean | null | undefined; children: React.ReactNode }) {
  return <div className="row"><Badge kind={ok ? 'ok' : 'bad'}>{ok ? '✓' : '✕'}</Badge><span>{children}</span></div>;
}

function Setup() {
  const { status } = useApp();
  return (
    <Card title="Setup guide">
      <div className="stack small">
        <Check ok={status?.modes.paper.configured}>Alpaca paper keys</Check>
        <Check ok={status?.ai.available}>OpenAI key (optional but recommended)</Check>
        <Check ok={status?.modes.live.configured}>Alpaca live keys (only when you are ready)</Check>
        <ol className="steps">
          <li><b>1. Create a free Alpaca account.</b> Go to app.alpaca.markets and sign up. Paper trading is free and needs no deposit.</li>
          <li><b>2. Get paper API keys.</b> In Alpaca, make sure the top-left account switcher shows <i>Paper</i>. On the Home page find <i>API Keys</i> → <i>Generate New Keys</i>. Copy the <i>Key ID</i> (starts with PK) and <i>Secret Key</i> (shown only once).</li>
          <li><b>3. (Recommended) Set the paper balance to $10,000.</b> In Alpaca's paper account menu choose <i>Reset account</i> and enter 10000. The app reads the real paper balance from Alpaca; the "starting balance" setting below should match it.</li>
          <li><b>4. Get an OpenAI key (paid, pay-as-you-go).</b> platform.openai.com → API keys → Create new secret key. Add a small credit balance (e.g. $5–10) and set a monthly limit under Billing. Without it the agents use simple rule-based logic.</li>
          <li><b>5. Enter keys on your server, not here.</b> Keys are stored as environment variables on your hosting service (e.g. Railway → your service → Variables): <code>ALPACA_PAPER_KEY_ID</code>, <code>ALPACA_PAPER_SECRET_KEY</code>, <code>OPENAI_API_KEY</code>. They never reach your phone or the web page. The service restarts automatically after you save.</li>
          <li><b>6. Test the connection</b> with the button below (Paper mode), then turn on <b>Autopilot</b> on the Dashboard.</li>
          <li><b>7. Live trading (later).</b> Only after weeks of paper results: add <code>ALPACA_LIVE_KEY_ID</code>, <code>ALPACA_LIVE_SECRET_KEY</code> and <code>ALLOW_LIVE_TRADING=true</code>, then complete the Live activation steps in this page while in LIVE view.</li>
        </ol>
        <div className="muted">Data: real-time quotes use Alpaca's free IEX feed ({status?.data.realtimeFeed.toUpperCase()}), which covers only part of US volume. Historical daily bars use the consolidated SIP feed delayed ≥15 minutes. Company fundamentals are not available from Alpaca and are not analyzed.</div>
      </div>
    </Card>
  );
}

function LiveActivation() {
  const act = usePoll<any>('/live/activation', 0);
  const { reloadStatus } = useApp();
  const [verify, setVerify] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<null | 'ack' | 'confirm'>(null);
  const s = act.data?.steps;
  const reload = () => { act.reload(); reloadStatus(); };
  return (
    <Card title={<span className="row">Live trading activation {act.data?.gate?.allowed ? <Badge kind="ok">ENABLED</Badge> : <Badge kind="bad">LOCKED</Badge>}</span>}>
      <div className="stack small">
        <div className="warn-box">Live mode trades REAL MONEY automatically. Losses are possible, including losses larger than expected if prices gap past stop orders. Use money you can afford to lose.</div>
        <ol className="steps">
          <li className={s?.envAllowsLive && s?.credentials ? 'done' : ''}>
            <b>1. Server configuration</b>
            <Check ok={s?.credentials}>Live keys set (ALPACA_LIVE_KEY_ID / ALPACA_LIVE_SECRET_KEY)</Check>
            <Check ok={s?.envAllowsLive}>ALLOW_LIVE_TRADING=true set on the server</Check>
          </li>
          <li className={s?.accountVerified ? 'done' : ''}>
            <b>2. Verify live account</b>
            <div className="muted">Checks the keys reach a real (non-paper), active, unblocked USD account.</div>
            {act.data?.activation?.verifiedAccount && <div>Verified account {act.data.activation.verifiedAccount.accountNumber} · {time(act.data.activation.verifiedAccount.verifiedAt)}</div>}
            {verify && <div className="ok-box">Account {verify.account.accountNumber}: equity {usd(verify.account.equity)}, cash {usd(verify.account.cash)}{verify.account.multiplier > 1 ? ' — margin account: the app still uses settled cash only' : ''}</div>}
            <ErrorBox error={err} />
            <button className="btn sm" disabled={!s?.credentials} onClick={async () => { setErr(null); try { setVerify(await api('/live/activation/verify-account', { method: 'POST' })); reload(); } catch (e) { setErr((e as Error).message); } }}>Verify live account</button>
          </li>
          <li className={s?.riskVerified ? 'done' : ''}>
            <b>3. Review live risk limits</b>
            {act.data?.limits && <div className="muted">Max {act.data.limits.maxPositionPct}% per position · {act.data.limits.maxExposurePct}% total exposure · {act.data.limits.maxDailyLossPct}% daily loss · {act.data.limits.maxDrawdownPct}% drawdown · {act.data.limits.maxRiskPerTradePct}% risk per trade · max {act.data.limits.maxOpenPositions} positions · no margin/shorts/options/penny stocks. (Change them on the Risk page in LIVE view.)</div>}
            <button className="btn sm" disabled={!s?.accountVerified} onClick={() => setStep('ack')}>I reviewed these limits</button>
          </li>
          <li className={s?.confirmed ? 'done' : ''}>
            <b>4. Final confirmation</b>
            <div className="row wrap">
              <button className="btn sm live-btn" disabled={!s?.accountVerified || !s?.riskVerified || !s?.envAllowsLive} onClick={() => setStep('confirm')}>Enable live trading…</button>
              {act.data?.activation?.enabled && <button className="btn sm" onClick={async () => { await api('/live/activation/disable', { method: 'POST' }); reload(); }}>Disable live trading</button>}
            </div>
          </li>
        </ol>
        {act.data?.gate && !act.data.gate.allowed && <div className="muted">Still locked because: {act.data.gate.reasons.join(' · ')}</div>}
        {act.data?.gate?.allowed && <div className="ok-box">Live orders are unlocked. Turn on Autopilot on the Dashboard (LIVE view) to let agents trade. You can disable at any time.</div>}
      </div>
      {step === 'ack' && <ConfirmAction title="Confirm live risk limits" danger={false} buttonLabel="Accept limits" description="These limits will be enforced on every live order. If you change them later, live trading pauses until you accept them again."
        run={(password) => api('/live/activation/ack-risk', { method: 'POST', body: { password, limitsHash: act.data.limitsHash } })} onDone={reload} onClose={() => setStep(null)} />}
      {step === 'confirm' && <ConfirmAction title="Enable LIVE trading" confirmText="ENABLE LIVE TRADING" buttonLabel="Enable live trading"
        description="After this, autonomous agents may place real orders in your live Alpaca account (once you turn on live autopilot)."
        run={(password, typed) => api('/live/activation/confirm', { method: 'POST', body: { password, confirmText: typed } })} onDone={reload} onClose={() => setStep(null)} />}
    </Card>
  );
}

const ENGINE_FIELDS: [string, string][] = [
  ['startingBalance', 'Starting balance ($) — baseline for total P&L'],
  ['scanIntervalMin', 'Full scan every (minutes, market hours)'],
  ['monitorIntervalMin', 'Check positions every (minutes)'],
  ['maxCandidatesResearched', 'Max stocks researched per cycle'],
  ['maxNewTradesPerCycle', 'Max new trades per cycle'],
  ['targetDeployedStrategies', 'Target number of deployed strategies'],
  ['strategyRefreshHours', 'Strategy lab runs at most every (hours)'],
  ['backtestYears', 'Backtest history (years)'],
  ['slippageBps', 'Assumed slippage (basis points per side)'],
  ['commissionPerShare', 'Assumed commission ($/share)'],
  ['maxAiCallsPerCycle', 'Max OpenAI calls per cycle (cost cap)'],
  ['maxCorrelation', 'Skip new buys more correlated than this with a holding (0.8 = 80%)'],
];

export default function Settings({ onLogout }: { onLogout: () => void }) {
  const { mode, status, reloadStatus } = useApp();
  const st = usePoll<any>(`/${mode}/settings`, 0);
  const auditLog = usePoll<{ audit: any[] }>(`/audit?mode=${mode}`, 30_000);
  const [form, setForm] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [test, setTest] = useState<any>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => { if (st.data) setForm(Object.fromEntries(ENGINE_FIELDS.map(([k]) => [k, String(st.data.engine[k])]))); }, [st.data]);
  return (
    <>
      <Setup />
      <Card title={`Connection test — ${mode.toUpperCase()}`}>
        <div className="stack small">
          <button className="btn" disabled={!status?.modes[mode].configured || testing} onClick={async () => { setTesting(true); try { setTest(await api(`/${mode}/test-connection`, { method: 'POST' })); } catch (e) { setTest({ error: (e as Error).message }); } finally { setTesting(false); } }}>{testing ? 'Testing…' : 'Test Alpaca connection'}</button>
          {!status?.modes[mode].configured && <div className="muted">No {mode} keys configured on the server.</div>}
          {test?.error && <ErrorBox error={test.error} />}
          {test?.account && <Check ok={test.account.ok}>Account: {test.account.ok ? `${test.account.accountNumber} (${test.account.status}), equity ${usd(test.account.equity)}` : test.account.error}</Check>}
          {test?.modeCheck && <Check ok={test.modeCheck === 'ok'}>Mode check: {test.modeCheck === 'ok' ? `keys belong to a ${mode} account` : test.modeCheck}</Check>}
          {test?.clock && <Check ok={test.clock.ok}>Market clock: {test.clock.ok ? (test.clock.isOpen ? 'market open' : 'market closed') : test.clock.error}</Check>}
          {test?.marketData && <Check ok={test.marketData.ok}>Market data ({test.marketData.feed?.toUpperCase()}): {test.marketData.ok ? `SPY ${usd(test.marketData.spy?.price)} at ${time(test.marketData.spy?.priceTime)}` : test.marketData.error}</Check>}
        </div>
      </Card>
      {mode === 'live' && <LiveActivation />}
      <Card title={`Engine settings — ${mode.toUpperCase()}`}>
        <div className="stack">
          <div className="form-grid">
            {ENGINE_FIELDS.map(([k, label]) => (
              <label key={k} className="field"><span>{label}</span><input inputMode="decimal" value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
                {st.data?.bounds[k] && <span className="hint">{st.data.bounds[k][0]} – {st.data.bounds[k][1]}</span>}</label>
            ))}
          </div>
          <ErrorBox error={err} />
          {msg && <div className="ok-box">{msg}</div>}
          <button className="btn primary" onClick={async () => { setErr(null); setMsg(null); try { await api(`/${mode}/settings`, { method: 'PUT', body: { engine: Object.fromEntries(Object.entries(form).map(([k, v]) => [k, Number(v)])) } }); setMsg('Saved.'); st.reload(); reloadStatus(); } catch (e) { setErr((e as Error).message); } }}>Save settings</button>
          <label className="row"><input type="checkbox" checked={Boolean(st.data?.engine.labAutoRun)} onChange={async (e) => { setErr(null); try { await api(`/${mode}/settings`, { method: 'PUT', body: { engine: { labAutoRun: e.target.checked } } }); st.reload(); } catch (x) { setErr((x as Error).message); } }} />
            <span className="small">Let the AI strategy lab propose and deploy strategies on its own (off = only the pre-registered Strategy Search and your own suggestions deploy strategies)</span></label>
          <div className="muted small">Risk limits live on the Risk page and need your password to change.</div>
        </div>
      </Card>
      <Card title="Audit log">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>Mode</th><th>Actor</th><th>Action</th><th>Details</th></tr></thead>
            <tbody>{(auditLog.data?.audit ?? []).map((a) => <tr key={a.id}><td className="small">{time(a.ts)}</td><td>{a.mode ?? '—'}</td><td>{a.actor}</td><td>{a.action}</td><td className="small muted" style={{ maxWidth: 360, wordBreak: 'break-word' }}>{a.details?.slice(0, 200)}</td></tr>)}</tbody>
          </table>
        </div>
      </Card>
      <button className="btn" onClick={async () => { await api('/auth/logout', { method: 'POST' }); setToken(null); onLogout(); }}>Log out</button>
    </>
  );
}

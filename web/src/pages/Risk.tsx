import { Fragment, useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, ConfirmAction, DataLabel, ErrorBox, Meter, Stat } from '../components/ui';
import { pct, time, usd } from '../format';

const LABELS: Record<string, [string, string]> = {
  maxPositionPct: ['Max per position', '% of equity'],
  maxExposurePct: ['Max total exposure', '% of equity'],
  maxDailyLossPct: ['Daily loss limit', '% — halts new orders for the day'],
  maxDrawdownPct: ['Max drawdown', '% from peak — halts until you reset'],
  maxRiskPerTradePct: ['Max risk per trade', '% of equity lost if stop hits'],
  maxOpenPositions: ['Max open positions', 'count'],
  minPrice: ['Minimum stock price', '$ (no penny stocks; floor $5)'],
  maxOrdersPerDay: ['Max new entries per day', 'count'],
  minAvgDollarVolume: ['Minimum liquidity', '$ average daily traded value'],
};

export default function Risk() {
  const { mode, reloadStatus } = useApp();
  const r = usePoll<any>(`/${mode}/risk`, 15_000);
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  const [action, setAction] = useState<null | 'save' | 'release' | 'clear' | 'peak' | 'liquidate'>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => setEdit(null), [mode]);
  const L = r.data?.limits;
  const a = r.data?.assessment;
  const h = r.data?.halt;
  return (
    <>
      <ErrorBox error={r.error ?? r.data?.accountError} />
      {msg && <div className="ok-box">{msg}</div>}
      <Card title="Trading status">
        <div className="stack">
          {h?.emergency ? (
            <div className="error-box">EMERGENCY STOP ACTIVE since {time(h.emergencyAt)} — {h.emergencyReason}. No new orders will be placed.</div>
          ) : h?.riskHalt ? (
            <div className="warn-box">Risk halt ({h.riskHalt.type.replace('_', ' ')}) since {time(h.riskHalt.at)}: {h.riskHalt.reason}</div>
          ) : (
            <div className="ok-box">No halts. New orders allowed (subject to every per-order check).</div>
          )}
          {mode === 'live' && r.data?.liveGate && !r.data.liveGate.allowed && <div className="warn-box">Live orders locked: {r.data.liveGate.reasons.join(' · ')}</div>}
          <div className="row wrap">
            {h?.emergency && <button className="btn sm" onClick={() => setAction('release')}>Release emergency stop</button>}
            {h?.riskHalt && <button className="btn sm" onClick={() => setAction('clear')}>Clear risk halt</button>}
            <button className="btn sm" onClick={() => setAction('peak')}>Reset drawdown peak</button>
            <button className="btn sm danger" onClick={() => setAction('liquidate')}>Sell all positions…</button>
          </div>
          <div className="muted small">The red ■ STOP button at the top is always available. It blocks new orders and cancels open buy orders, but never sells your holdings. Selling everything is the separate button above.</div>
        </div>
      </Card>

      <div className="stats">
        <Stat label="Equity" value={usd(a?.equity)} />
        <Stat label="Peak equity" value={usd(r.data?.peakEquity)} />
        <Stat label="Open positions" value={a ? `${a.positions} / ${L?.maxOpenPositions}` : '—'} />
        <Stat label="Margin in use" value={a ? (a.marginInUse ? 'YES' : 'No') : '—'} toneClass={a?.marginInUse ? 'neg' : ''} />
      </div>

      <Card title="Limit usage">
        {L && (
          <>
            <Meter label="Total exposure" value={a?.exposurePct} max={L.maxExposurePct} />
            <Meter label="Today's loss" value={a?.dailyLossPct} max={L.maxDailyLossPct} />
            <Meter label="Drawdown from peak" value={a?.drawdownPct} max={L.maxDrawdownPct} />
          </>
        )}
        <DataLabel>Computed by the deterministic risk engine from your live Alpaca {mode} account. AI agents cannot change these limits or bypass the checks.</DataLabel>
      </Card>

      <Card title={`Risk limits — ${mode.toUpperCase()}`} right={!edit && L && <button className="btn sm" onClick={() => setEdit(Object.fromEntries(Object.entries(L).map(([k, v]) => [k, String(v)])))}>Edit</button>}>
        {L && !edit && (
          <dl className="kv">
            {Object.keys(LABELS).map((k) => (<Fragment key={k}><dt>{LABELS[k][0]}</dt><dd>{k === 'minAvgDollarVolume' ? usd(L[k], 0) : k === 'minPrice' ? usd(L[k]) : k.endsWith('Pct') ? `${L[k]}%` : L[k]}</dd></Fragment>))}
            <dt>Margin / leverage</dt><dd>Never</dd>
            <dt>Short selling / options</dt><dd>Never</dd>
          </dl>
        )}
        {edit && (
          <div className="stack">
            {mode === 'live' && <div className="warn-box">Changing live limits pauses live trading until you re-verify them in Settings → Live activation.</div>}
            <div className="form-grid">
              {Object.keys(LABELS).map((k) => (
                <label className="field" key={k}><span>{LABELS[k][0]}</span>
                  <input inputMode="decimal" value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />
                  <span className="hint">{LABELS[k][1]} · allowed {r.data.bounds[k][0]}–{r.data.bounds[k][1]}</span>
                </label>
              ))}
            </div>
            <div className="row"><button className="btn primary" onClick={() => setAction('save')}>Save limits…</button><button className="btn" onClick={() => setEdit(null)}>Cancel</button></div>
          </div>
        )}
      </Card>

      <Card title="Risk decisions log">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Time</th><th>Check</th><th>Symbol</th><th>Result</th><th>Details</th></tr></thead>
            <tbody>
              {(r.data?.events ?? []).map((e: any) => {
                const d = JSON.parse(e.details ?? '{}');
                return (
                  <tr key={e.id}>
                    <td className="small">{time(e.ts)}</td><td className="small">{e.type}</td><td><b>{e.symbol ?? ''}</b></td>
                    <td>{e.approved === null ? <Badge kind="warn">event</Badge> : e.approved ? <Badge kind="ok">pass</Badge> : <Badge kind="bad">blocked</Badge>}</td>
                    <td className="small">{d.violations?.length ? d.violations.join('; ') : d.checks ? `${d.checks.length} checks passed` : `daily loss ${pct(d.dailyLossPct)} · drawdown ${pct(d.drawdownPct)}`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {action === 'save' && edit && (
        <ConfirmAction title="Change risk limits" danger={false} buttonLabel="Save limits"
          description={`New ${mode.toUpperCase()} limits take effect immediately for every future order.`}
          run={(password) => api(`/${mode}/risk/limits`, { method: 'PUT', body: { password, confirm: true, limits: Object.fromEntries(Object.entries(edit).map(([k, v]) => [k, Number(v)])) } })}
          onDone={() => { setEdit(null); setMsg('Limits saved.'); r.reload(); reloadStatus(); }} onClose={() => setAction(null)} />
      )}
      {action === 'release' && (
        <ConfirmAction title="Release emergency stop" danger={false} buttonLabel="Release" description="New orders become possible again. Autopilot stays off until you turn it on."
          run={(password) => api(`/${mode}/emergency-stop/release`, { method: 'POST', body: { password } })} onDone={() => { r.reload(); reloadStatus(); }} onClose={() => setAction(null)} />
      )}
      {action === 'clear' && (
        <ConfirmAction title="Clear risk halt" danger={false} buttonLabel="Clear halt" description="Only do this after reviewing why the limit was breached. If the condition is still true, the next cycle will halt again."
          run={(password) => api(`/${mode}/risk/clear-halt`, { method: 'POST', body: { password } })} onDone={() => { r.reload(); reloadStatus(); }} onClose={() => setAction(null)} />
      )}
      {action === 'peak' && (
        <ConfirmAction title="Reset drawdown peak" danger={false} buttonLabel="Reset peak" description="Sets the peak equity used for the drawdown limit to your current equity."
          run={(password) => api(`/${mode}/risk/reset-peak`, { method: 'POST', body: { password } })} onDone={() => r.reload()} onClose={() => setAction(null)} />
      )}
      {action === 'liquidate' && (
        <ConfirmAction title={`Sell ALL positions — ${mode.toUpperCase()}`} confirmText="SELL EVERYTHING" buttonLabel="Sell everything at market"
          description={<>This activates the emergency stop, cancels orders, and sells every long position in your <b>{mode}</b> account at market price. {mode === 'live' ? 'This uses REAL MONEY and cannot be undone.' : ''}</>}
          run={(password, typed) => api(`/${mode}/liquidate`, { method: 'POST', body: { password, confirmText: typed } })}
          onDone={(res: any) => { setMsg(`Liquidation sent: ${res.results.map((x: any) => `${x.symbol} ${x.ok ? '✓' : `✕ ${x.error}`}`).join(', ') || 'no positions'}`); r.reload(); reloadStatus(); }} onClose={() => setAction(null)} />
      )}
    </>
  );
}

import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, DataLabel, Empty, ErrorBox } from '../components/ui';
import { LineChart } from '../components/LineChart';
import { num, pct, time } from '../format';
import { StatsTable } from './Strategies';

function Result({ r }: { r: any }) {
  const curve = r.equity_curve ?? r.equityCurve ?? [];
  const isPts = curve.filter((p: any) => p.segment === 'in').map((p: any) => ({ t: p.t, v: (p.equity - 1) * 100 }));
  const oosPts = curve.filter((p: any) => p.segment === 'out').map((p: any) => ({ t: p.t, v: (p.equity - 1) * 100 }));
  const verdict = r.verdict ?? { reasons: r.reasons, overfitWarnings: r.overfitWarnings, robustness: r.robustness };
  const trades = r.sample_trades ?? r.sampleTrades ?? [];
  const qualified = r.qualified === 1 || r.qualified === true;
  return (
    <div className="stack small">
      <div className="row wrap">{qualified ? <Badge kind="ok">Qualifies for deployment</Badge> : <Badge kind="bad">Does not qualify</Badge>}</div>
      {isPts.length + oosPts.length > 1 ? (
        <LineChart series={[{ points: isPts.concat(oosPts.slice(0, 1)), color: '#8494a7', label: 'In-sample' }, ...(oosPts.length ? [{ points: oosPts, color: '#3ddc97', label: 'Out-of-sample' }] : [])]} format={(v) => `${v.toFixed(1)}%`} baseline={0} />
      ) : <Empty>Too few trades to plot.</Empty>}
      <DataLabel>Cumulative return assuming 10% of capital per trade, trades compounded in exit order.</DataLabel>
      <div className="table-wrap"><StatsTable is={r.in_sample ?? r.inSample} oos={r.out_sample ?? r.outSample} /></div>
      {(verdict?.reasons ?? []).map((x: string) => <div key={x} className="neg">✕ {x}</div>)}
      {(verdict?.overfitWarnings ?? []).map((x: string) => <div key={x} className="warn">⚠ {x}</div>)}
      {verdict?.robustness && (
        <>
          <h3>Robustness checks (anti-overfitting)</h3>
          <div>
            Out-of-sample periods profitable: <b>{verdict.robustness.profitablePeriods} of {verdict.robustness.periods.length}</b>{' '}
            <span className="muted">({verdict.robustness.periods.map((p: any) => `${p.from.slice(0, 7)}: ${pct(p.returnPct, 1)} / ${p.trades} trades`).join(' · ')})</span>
          </div>
          <div>
            Nearby settings still profitable: <b>{Math.round(verdict.robustness.neighborPassRate * 100)}%</b>{' '}
            <span className="muted">(each setting nudged ±20%: {verdict.robustness.neighbors.map((n: any) => `${n.change} → PF ${num(n.oosProfitFactor)}`).join(' · ')})</span>
          </div>
        </>
      )}
      {(verdict?.caveats ?? ['Past performance does not guarantee future results.']).map((x: string) => <div key={x} className="muted">ⓘ {x}</div>)}
      {trades.length > 0 && (
        <>
          <h3>Recent out-of-sample trades</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Symbol</th><th>Entry</th><th>Exit</th><th className="r">Return (net)</th><th>Exit reason</th></tr></thead>
              <tbody>{trades.slice().reverse().map((t: any, i: number) => (
                <tr key={i}><td>{t.symbol}</td><td>{t.entryDate.slice(0, 10)}</td><td>{t.exitDate.slice(0, 10)}</td><td className={`r ${t.ret > 0 ? 'pos' : 'neg'}`}>{pct(t.ret * 100)}</td><td>{t.reason}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

export default function Backtesting() {
  const { mode, status } = useApp();
  const [params] = useSearchParams();
  const [selId, setSelId] = useState<string | null>(params.get('id'));
  const list = usePoll<{ backtests: any[] }>(`/${mode}/backtests`, 30_000);
  const detail = usePoll<{ backtest: any }>(selId ? `/${mode}/backtests/${selId}` : null, 0);
  const tpl = usePoll<any>('/templates', 0);
  const [template, setTemplate] = useState('trend_pullback');
  const [form, setForm] = useState<Record<string, string>>({});
  const [adhoc, setAdhoc] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const t = (tpl.data?.templates ?? []).find((x: any) => x.id === template);
  useEffect(() => {
    if (!t) return;
    setForm(Object.fromEntries(Object.entries(t.params).map(([k, s]: [string, any]) => [k, String(s.int ? Math.round((s.min + s.max) / 2) : +((s.min + s.max) / 2).toFixed(2))])));
  }, [template, tpl.data]);

  return (
    <>
      <Card title="Run your own backtest">
        <div className="stack">
          <div className="muted small">Test a rule set on the same 30-stock basket, cost model and in/out-of-sample split the agents use. This only shows results. To have it reviewed and possibly deployed, tap "Send to strategy lab" after the test.</div>
          <label className="field"><span>Strategy template</span>
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              {(tpl.data?.templates ?? []).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </label>
          {t && <div className="muted small">{t.description}</div>}
          <div className="form-grid">
            {t && Object.entries(t.params).map(([k, s]: [string, any]) => (
              <label key={k} className="field"><span>{s.description}</span>
                <input inputMode="decimal" value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
                <span className="hint">{s.min} – {s.max}</span>
              </label>
            ))}
          </div>
          <ErrorBox error={err} />
          <button className="btn primary" disabled={busy || !status?.modes[mode].configured} onClick={async () => {
            setBusy(true); setErr(null); setAdhoc(null); setSent(null);
            try { setAdhoc(await api(`/${mode}/backtests/adhoc`, { method: 'POST', body: { template, params: Object.fromEntries(Object.entries(form).map(([k, v]) => [k, Number(v)])) } })); }
            catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
          }}>{busy ? 'Downloading history & testing… (can take ~30s)' : 'Run backtest'}</button>
          {!status?.modes[mode].configured && <div className="muted small">Requires Alpaca keys (used to download historical prices).</div>}
          {adhoc && (<>{adhoc.notes?.length > 0 && <div className="warn-box">{adhoc.notes.join('; ')}</div>}<Result r={adhoc.result} />
            {sent ? <div className="ok-box">{sent}</div> : (
              <button className="btn" onClick={async () => {
                setErr(null);
                try {
                  const r = await api(`/${mode}/strategies/suggest`, { method: 'POST', body: { template, params: adhoc.params } });
                  setSent(`Sent "${r.strategy.name}" to the strategy lab. It gets the full checks plus the Critic review; see the Strategies page for the result.`);
                } catch (e) { setErr((e as Error).message); }
              }}>Send to strategy lab (can be deployed if it passes)</button>
            )}
          </>)}
        </div>
      </Card>

      {selId && (
        <Card title={detail.data ? `${detail.data.backtest.name ?? 'Backtest'} — ${time(detail.data.backtest.created_at)}` : 'Backtest'} right={<button className="btn sm" onClick={() => setSelId(null)}>Close</button>}>
          {detail.error ? <ErrorBox error={detail.error} /> : detail.data ? (
            <>
              <div className="muted small">Period {detail.data.backtest.period_start?.slice(0, 10)} → {detail.data.backtest.period_end?.slice(0, 10)} · out-of-sample from {detail.data.backtest.split_date?.slice(0, 10)} · {detail.data.backtest.symbols.length} symbols · slippage {detail.data.backtest.costs.slippageBps} bps/side</div>
              <pre style={{ margin: '8px 0' }}>{JSON.stringify(detail.data.backtest.params, null, 1)}</pre>
              <Result r={detail.data.backtest} />
            </>
          ) : <Empty>Loading…</Empty>}
        </Card>
      )}

      <Card title="Agent backtests">
        {!list.data?.backtests?.length ? <Empty>No backtests yet. The strategy lab runs them automatically.</Empty> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Strategy</th><th className="r">OOS trades</th><th className="r">OOS PF</th><th className="r">OOS exp.</th><th>Result</th></tr></thead>
              <tbody>{list.data.backtests.map((b) => (
                <tr key={b.id} className="click" onClick={() => { setSelId(b.id); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                  <td className="small">{time(b.created_at)}</td><td>{b.name}</td>
                  <td className="r">{b.out_sample?.trades}</td><td className="r">{num(b.out_sample?.profitFactor)}</td><td className="r">{pct(b.out_sample?.expectancyPct)}</td>
                  <td>{b.qualified ? <Badge kind="ok">qualified</Badge> : <Badge kind="bad">rejected</Badge>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

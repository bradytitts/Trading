import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, Empty, ErrorBox } from '../components/ui';
import { LineChart } from '../components/LineChart';
import { num, pct, time } from '../format';

function StatRow({ s }: { s: any }) {
  if (!s) return <span className="muted">—</span>;
  return (
    <span>
      {s.trades} trades · PF <b>{num(s.profitFactor)}</b> · exp. <b>{pct(s.expectancyPct)}</b>/trade · max DD {pct(s.maxDrawdownPct, 1, false)} · t {num(s.tStat)} · CAGR {pct(s.cagrPct, 1)}
      {s.drawdownHalts ? ` · ${s.drawdownHalts} drawdown halt(s)` : ''}
    </span>
  );
}

const paramText = (p: Record<string, number>) => Object.entries(p).map(([k, v]) => `${k} ${v}`).join(', ');
const overlayText = (o: any) =>
  !o ? '' : [o.quality && 'quality filter', o.shortFilter && 'heavy-shorting filter', o.ranking === 'combined' && 'ranked by combined score'].filter(Boolean).join(' · ');

const SOURCE_LABEL: Record<string, string> = {
  insider: 'Insider buying (SEC Form 4)',
  fundamentals: 'Company quality (SEC yearly reports)',
  short_volume: 'Short selling (FINRA daily short-sale volume)',
};

function sourceText(key: string, d: any) {
  if (!d) return 'not downloaded yet';
  if (d.error) return d.error;
  if (key === 'insider') return `${d.purchases ?? 0} insider purchases${d.from ? `, filed ${d.from} → ${d.to}` : ''} (${d.loaded}/${d.quarters} quarters${d.missing ? `, ${d.missing} not published yet` : ''})`;
  if (key === 'fundamentals') return `${d.companies ?? 0} companies, ${d.yearlyReports ?? 0} yearly reports${d.earliestFiled ? ` from ${d.earliestFiled}` : ''}${d.noCik?.length ? ` · no SEC ID for ${d.noCik.join(', ')}` : ''}`;
  return `${d.rows ?? 0} stock-days${d.from ? `, ${d.from} → ${d.to}` : ''}${d.missing ? ` · ${d.missing} days without a file (holidays etc.)` : ''}`;
}

function ResearchData() {
  const st = usePoll<any>('/paper/research-data', 10_000);
  const [err, setErr] = useState<string | null>(null);
  const [showBuys, setShowBuys] = useState(false);
  const d = st.data;
  const buys: any[] = d?.latestBuys ?? [];
  return (
    <Card title="Research data">
      <div className="stack small">
        <div className="muted">
          Free public data, saved with the date it became public so tests never peek ahead. <b>Insider buying</b> comes from SEC Form 4 filings: executives and directors must report trades in their own company's stock within 2 business days. It's the same data sites like OpenInsider show. <b>Company quality</b> uses yearly revenue and profit from SEC filings. <b>Short selling</b> uses FINRA's daily short-sale volume, a daily stand-in for short interest.
        </div>
        {d && !d.secConfigured && (
          <div className="warn-box">SEC data needs one Railway variable: <b>SEC_USER_AGENT</b>, set to an app name plus your contact email, e.g. <code>AI-Trading-Lab yourname@gmail.com</code>. The SEC asks every automated program to identify itself. Short-selling data works without it.</div>
        )}
        {d && Object.keys(SOURCE_LABEL).map((k) => {
          const s = d.sources?.[k];
          return (
            <div key={k} className="row wrap">
              <Badge kind={s?.ok ? 'ok' : s ? 'bad' : 'testing'}>{s?.ok ? 'ready' : s ? 'problem' : 'not yet'}</Badge>
              <b>{SOURCE_LABEL[k]}</b>
              <span className="muted">{sourceText(k, s?.detail)}{s?.updatedAt ? ` · updated ${time(s.updatedAt)}` : ''}</span>
              {s?.detail?.errors?.length > 0 && <span className="neg">{s.detail.errors.slice(0, 3).join(' · ')}</span>}
            </div>
          );
        })}
        {d?.running && <div className="warn-box">Downloading: {d.running}</div>}
        <ErrorBox error={err} />
        <button className="btn" disabled={Boolean(d?.running)} onClick={async () => {
          setErr(null);
          try { await api('/paper/research-data/refresh', { method: 'POST' }); st.reload(); } catch (e) { setErr((e as Error).message); }
        }}>{d?.running ? 'Downloading…' : 'Download research data'}</button>
        <div className="muted">The first download takes a while (about 30–60 minutes: 10 years of SEC and FINRA files). You can leave the page. Later refreshes only fetch what's new, and run by themselves once a day while a strategy uses this data.</div>
        {buys.length > 0 && (
          <>
            <div className="row wrap"><h3>Latest insider purchases</h3><button className="btn sm ghost" onClick={() => setShowBuys(!showBuys)}>{showBuys ? 'Hide' : 'Show'}</button></div>
            {showBuys && (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Stock</th><th>Filed</th><th>Who</th><th className="r">Bought</th></tr></thead>
                  <tbody>
                    {buys.map((b, i) => (
                      <tr key={i}>
                        <td><b>{b.symbol}</b></td>
                        <td>{b.filed}</td>
                        <td><div>{b.owner_name}</div><div className="muted small">{b.relationship}</div></td>
                        <td className="r">${num(b.value, 0)}<div className="muted small">{num(b.shares, 0)} @ ${num(b.price)}</div></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

export default function Search() {
  const { mode, status } = useApp();
  const [runId, setRunId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const sum = usePoll<any>(mode === 'paper' ? '/paper/search' : null, 5_000);
  const runs: any[] = sum.data?.runs ?? [];
  const run = runs.find((r) => r.id === runId) ?? runs[0];
  const tests = usePoll<{ tests: any[] }>(run ? `/paper/search/runs/${run.id}` : null, run?.status === 'running' ? 5_000 : 0);
  useEffect(() => { if (run && run.status !== 'running') tests.reload(); }, [run?.status]);

  if (mode !== 'paper') return <Card title="Strategy search"><div className="warn-box">The strategy search runs in paper mode only. Switch to PAPER at the top.</div></Card>;
  const list = tests.data?.tests ?? [];
  const finalists = list.filter((t) => t.finalist);
  const R = sum.data?.rules;
  const L = run?.limits;

  return (
    <>
      <Card title="Pre-registered strategy search">
        <div className="stack small">
          <div className="muted">A fixed list of {sum.data?.candidates ?? '…'} strategies (six families, two standard versions each; RSI(2) is one family with no special treatment) is tested on data <b>through 2018 only</b>, as a whole portfolio under your current risk limits. Every test is logged, pass or fail.</div>
          {R && (
            <ul className="rules">
              <li>Finalists need a plausible reason, <b>{R.minTrades}+ trades</b> and <b>profit factor above {R.minProfitFactor}</b> after costs.</li>
              <li>The bar gets stricter as more strategies are tested: the result must be statistically significant after accounting for <b>every</b> strategy tested so far (next search: <b>{sum.data.nextBar.cumulativeTested}</b> in total → t-statistic of <b>{num(sum.data.nextBar.minTStat)}</b>+).</li>
              <li>Ranked by {R.ranking}. At most {R.maxFinalists} finalists, one per family.</li>
              <li>Each finalist is tested <b>once</b> on {R.holdoutStart.slice(0, 4)} onward, with frozen settings. No retuning after.</li>
              <li>Finalists still profitable after costs on {R.holdoutStart.slice(0, 4)}+ (profit factor above {R.holdoutDeploy.minProfitFactor}, {R.holdoutDeploy.minTrades}+ trades) are paper traded with your risk limits.</li>
              <li>If nothing passes, that's the answer. The bar is never lowered.</li>
            </ul>
          )}
          <div>Strategies tested so far (all searches): <b>{sum.data?.totalTested ?? '—'}</b></div>
          <ErrorBox error={err} />
          {(sum.data?.sets ?? []).map((s: any) => (
            <div key={s.key} className="stack">
              <button className={`btn ${s.key === 'core' ? 'primary' : ''}`} disabled={!status?.modes.paper.configured || Boolean(sum.data?.running)} onClick={async () => {
                setErr(null);
                try { const r = await api('/paper/search/run', { method: 'POST', body: { set: s.key } }); setRunId(r.runId); sum.reload(); } catch (e) { setErr((e as Error).message); }
              }}>{sum.data?.running ? 'Search running…' : `Run search: ${s.label}`}</button>
              <div className="muted">Running it makes the bar t ≥ {num(s.nextBar.minTStat)} ({s.nextBar.cumulativeTested} tested in total).{s.key === 'research' ? ' Needs the research data below to be downloaded first.' : ''}{s.key === 'silver' ? ' Downloads 1-minute bars for QQQ and SPY since 2016 (about 5–15 minutes). If a version passes, it trades in paper between 10 and 11am New York time and always closes by 3:55pm.' : ''}</div>
            </div>
          ))}
          <div className="muted">Takes a few minutes (downloads ~10 years of daily prices for ~170 symbols). You can leave the page.</div>
        </div>
      </Card>

      {!run && <Empty>No searches yet.</Empty>}
      {run && (
        <Card title={<span className="row wrap">Search {run.id.slice(-6)} <Badge kind={run.status === 'completed' ? 'ok' : run.status === 'running' ? 'testing' : 'bad'}>{run.status}</Badge></span>} right={<span className="muted small">{time(run.started_at)}</span>}>
          <div className="stack small">
            {run.status === 'running' && <div className="warn-box">{run.progress} ({run.tested} logged so far)</div>}
            {run.error && <ErrorBox error={run.error} />}
            {run.outcome && <div className={run.outcome.deployed?.length ? 'ok-box' : 'warn-box'}><b>{run.outcome.message}</b></div>}
            <div>Tested in this search: <b>{run.tested}</b> · total ever tested: <b>{run.cumulative_tested}</b> · bar: t ≥ <b>{num(run.bar?.minTStat)}</b>, {run.bar?.minTrades}+ trades, PF &gt; {run.bar?.minProfitFactor}</div>
            {run.outcome?.holdoutPreviouslyUsed > 0 && <div className="warn-box">2019+ data had already been used by {run.outcome.holdoutPreviouslyUsed} earlier finalist test(s), so it is no longer a perfectly clean out-of-sample check for this search.</div>}
            {L && <div className="muted">Risk limits used: {L.maxPositionPct}% per position, {L.maxExposurePct}% total, {L.maxOpenPositions} positions, {L.maxRiskPerTradePct}% risk per trade, {L.maxOrdersPerDay} new entries/day, {L.maxDailyLossPct}% daily loss, halt at {L.maxDrawdownPct}% drawdown, min price ${L.minPrice}. Starting equity ${num(run.rules?.startingEquity, 0)}, slippage {run.rules?.costs?.slippageBps} bps per side.</div>}
            {run.universe && (
              <div className="muted">
                Universe: {run.universe.withData} of {run.universe.requested} symbols had data (earliest {run.universe.earliestData}). Delisted companies with data: {run.universe.delistedWithData.length} of {run.universe.delistedRequested}{run.universe.delistedWithData.length ? ` (${run.universe.delistedWithData.join(', ')})` : ''}.
                {run.universe.missing.length > 0 && <> No data: {run.universe.missing.join(', ')}.</>}
                {run.universe.notes?.map((n: string) => <div key={n}>{n}</div>)}
              </div>
            )}

            {finalists.length > 0 && <h3>Finalists</h3>}
            {finalists.map((f) => (
              <div key={f.id} className="card-inner stack">
                <div className="row wrap"><b>{f.templateName}</b> <Badge kind={f.holdout?.passed ? 'ok' : 'bad'}>{f.holdout ? (f.holdout.passed ? 'held up on 2019+' : 'failed on 2019+') : 'awaiting one-time test'}</Badge>{f.strategy_id && <Badge kind="ai">paper trading</Badge>}</div>
                <div className="muted">{paramText(f.params)}</div>
                {f.overlay && <div className="muted">Data filters: {overlayText(f.overlay)}</div>}
                <div className="muted">Why it might work: {f.rationale}</div>
                <div>Through 2018: <StatRow s={f.stats} /></div>
                <div>2019 onward (single test): <StatRow s={f.holdout} /></div>
                {f.holdout?.equityCurve?.length > 1 && (
                  <LineChart height={140} format={(v) => `$${Math.round(v)}`} baseline={run.rules?.startingEquity}
                    series={[{ label: 'Equity, 2019+', color: '#4ea1ff', points: f.holdout.equityCurve.map((p: any) => ({ t: p.t, v: p.equity })) }]} />
                )}
              </div>
            ))}

            <div className="row wrap"><h3>All {list.length} tests</h3><button className="btn sm ghost" onClick={() => setShowAll(!showAll)}>{showAll ? 'Hide' : 'Show'}</button></div>
            {showAll && (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>#</th><th>Strategy</th><th className="r">Trades</th><th className="r">PF</th><th className="r">Exp.</th><th className="r">Max DD</th><th className="r">t</th><th>Result</th></tr></thead>
                  <tbody>
                    {list.map((t) => (
                      <tr key={t.id}>
                        <td>{t.seq}</td>
                        <td><div>{t.templateName}{t.overlay ? ` + ${overlayText(t.overlay)}` : ''}</div><div className="muted small">{paramText(t.params)}</div></td>
                        <td className="r">{t.stats?.trades}</td>
                        <td className="r">{num(t.stats?.profitFactor)}</td>
                        <td className="r">{pct(t.stats?.expectancyPct)}</td>
                        <td className="r">{pct(t.stats?.maxDrawdownPct, 1, false)}</td>
                        <td className="r">{num(t.stats?.tStat)}</td>
                        <td>{t.passed ? <span className="pos">✓ passed{t.finalist ? ' · finalist' : ''}</span> : <span className="neg small">{t.fail_reasons.join('; ')}</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Card>
      )}

      <ResearchData />

      {runs.length > 1 && (
        <Card title="Earlier searches">
          <div className="stack small">
            {runs.map((r) => (
              <button key={r.id} className="btn sm ghost" onClick={() => setRunId(r.id)}>{time(r.started_at)} · {r.status} · {r.tested} tested · {r.outcome?.message ?? r.error ?? ''}</button>
            ))}
          </div>
        </Card>
      )}
    </>
  );
}

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, Empty, RunCycleButtons } from '../components/ui';
import { num, pct, signedUsd, time, tone } from '../format';

const ORDER = ['deployed', 'testing', 'proposed', 'rejected', 'retired'];

export function StatsTable({ is, oos }: { is: any; oos: any }) {
  const rows: [string, (x: any) => string][] = [
    ['Trades', (x) => num(x?.trades, 0)],
    ['Win rate', (x) => pct(x ? x.winRate * 100 : null, 0, false)],
    ['Expectancy / trade', (x) => pct(x?.expectancyPct, 2)],
    ['Profit factor', (x) => num(x?.profitFactor)],
    ['Max drawdown', (x) => pct(x?.maxDrawdownPct, 1, false)],
    ['Sharpe (trade-based)', (x) => num(x?.sharpe)],
    ['Avg days held', (x) => num(x?.avgBarsHeld, 1)],
  ];
  return (
    <table>
      <thead><tr><th></th><th className="r">In-sample</th><th className="r">Out-of-sample</th></tr></thead>
      <tbody>{rows.map(([l, f]) => <tr key={l}><td className="muted">{l}</td><td className="r">{f(is)}</td><td className="r"><b>{f(oos)}</b></td></tr>)}</tbody>
    </table>
  );
}

export default function Strategies() {
  const { mode, status, reloadStatus } = useApp();
  const res = usePoll<{ strategies: any[] }>(`/${mode}/strategies`, 20_000);
  const tpl = usePoll<any>('/templates', 0);
  const [open, setOpen] = useState<string | null>(null);
  const list = [...(res.data?.strategies ?? [])].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const Q = tpl.data?.qualification;
  return (
    <>
      <Card title="Strategy lab" right={status?.modes[mode].configured && <RunCycleButtons mode={mode} kinds={['develop']} onStarted={reloadStatus} />}>
        <div className="small muted stack">
          <div>The Strategy agent proposes rules from four templates (trend pullback, volume breakout, moving-average crossover, momentum). The Backtesting agent tests each on ~{4} years of daily data for 30 large companies, with slippage and fees. The last 30% of the period is held out as <b>out-of-sample</b> data that the rules never saw.</div>
          {Q && <div>A strategy is deployed only if out-of-sample it has ≥{Q.minOosTrades} trades, profit factor ≥{Q.minOosProfitFactor}, expectancy ≥{Q.minOosExpectancyPct}% per trade after costs, drawdown ≤{Q.maxOosDrawdownPct}%, stays profitable in at least {tpl.data?.robustness?.minProfitablePeriods ?? 2} of {tpl.data?.robustness?.periods ?? 3} separate out-of-sample periods, keeps working when each setting is nudged ±20%, and the Critic agent approves. Strategies are retired automatically if live results deteriorate.</div>}
          <div className="warn-box">Backtests are not proof of future profits. Many ideas fail; finding none that qualify is a normal, safe outcome.</div>
        </div>
      </Card>
      {!list.length && <Empty>No strategies yet. Run the strategy lab.</Empty>}
      {list.map((s) => (
        <Card key={s.id} title={<span className="row wrap">{s.name} <Badge kind={s.status}>{s.status}</Badge>{s.ai_used ? <Badge kind="ai">AI-designed</Badge> : <Badge>rule-generated</Badge>}</span>}
          right={<button className="btn sm ghost" onClick={() => setOpen(open === s.id ? null : s.id)}>{open === s.id ? 'Less' : 'Details'}</button>}>
          <div className="small stack">
            <div className="muted">{s.templateName} · created {time(s.created_at)}{s.deployed_at ? ` · deployed ${time(s.deployed_at)}` : ''}{s.retired_at ? ` · retired ${time(s.retired_at)}` : ''}</div>
            {s.status_reason && <div>{s.status_reason}</div>}
            <div className="row wrap">
              {s.backtest && <span>Backtest OOS: {s.backtest.outSample.trades} trades, PF <b>{num(s.backtest.outSample.profitFactor)}</b>, exp. {pct(s.backtest.outSample.expectancyPct)}</span>}
              {(s.status === 'deployed' || s.status === 'retired') && <span>· Live: {s.live.trades} trades, win {pct(s.live.winRate * 100, 0, false)}, <span className={tone(s.live.totalPl)}>{signedUsd(s.live.totalPl)}</span></span>}
            </div>
            {open === s.id && (
              <>
                <h3>Hypothesis</h3>
                <div>{s.rationale || '—'}</div>
                <h3>Rules (parameters)</h3>
                <pre>{JSON.stringify(s.params, null, 2)}</pre>
                {s.backtest && (
                  <>
                    <h3>Backtest ({s.backtest.periodStart?.slice(0, 10)} → {s.backtest.periodEnd?.slice(0, 10)}, out-of-sample from {s.backtest.splitDate?.slice(0, 10)})</h3>
                    <div className="table-wrap"><StatsTable is={s.backtest.inSample} oos={s.backtest.outSample} /></div>
                    {[...(s.backtest.verdict?.reasons ?? []), ...(s.backtest.verdict?.overfitWarnings ?? [])].map((r: string) => <div key={r} className="neg">✕ {r}</div>)}
                    <Link to={`/backtesting?id=${s.backtest.id}`}>Open full backtest →</Link>
                  </>
                )}
                {s.status === 'deployed' && (
                  <button className="btn sm" onClick={async () => { if (confirm(`Retire "${s.name}"? It will stop opening new trades; open positions keep their exits.`)) { await api(`/${mode}/strategies/${s.id}/retire`, { method: 'POST' }); res.reload(); } }}>Retire strategy</button>
                )}
              </>
            )}
          </div>
        </Card>
      ))}
    </>
  );
}

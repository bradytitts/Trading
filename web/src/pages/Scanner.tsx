import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, DataLabel, Empty, RunCycleButtons } from '../components/ui';
import { ago, num, pct, usd } from '../format';
import { RegimeBadge } from './shared';

export default function Scanner() {
  const { mode, status, reloadStatus } = useApp();
  const scan = usePoll<{ scan: any }>(`/${mode}/scans/latest`, 30_000);
  const research = usePoll<{ research: any[] }>(`/${mode}/research`, 60_000);
  const s = scan.data?.scan;
  const r = s?.regime;
  const filtered = Object.entries(s?.filteredOut ?? {}) as [string, string][];
  return (
    <>
      <Card title="Market conditions" right={status?.modes[mode].configured && <RunCycleButtons mode={mode} kinds={['full']} onStarted={reloadStatus} />}>
        {!s ? (
          <Empty>No scan yet. Run a full cycle (the Scout scans even when the market is closed).</Empty>
        ) : (
          <div className="stack">
            <div className="row wrap">Regime <RegimeBadge label={r?.label} /> <span className="muted small">{s.universeSize} stocks scanned {ago(s.ts)}</span></div>
            <div className="stats">
              <div className="stat"><div className="stat-l">SPY &gt; 200d avg</div><div className="stat-v">{r?.spyAbove200 == null ? 'n/a' : r.spyAbove200 ? 'Yes' : 'No'}</div></div>
              <div className="stat"><div className="stat-l">SPY &gt; 50d avg</div><div className="stat-v">{r?.spyAbove50 == null ? 'n/a' : r.spyAbove50 ? 'Yes' : 'No'}</div></div>
              <div className="stat"><div className="stat-l">Breadth</div><div className="stat-v">{pct(r?.breadthAbove50Pct, 0, false)}</div><div className="stat-s muted">above 50-day avg</div></div>
              <div className="stat"><div className="stat-l">SPY volatility</div><div className="stat-v">{pct(r?.spyVolAnnualPct, 1, false)}</div><div className="stat-s muted">annualized, 20d</div></div>
              <div className="stat"><div className="stat-l">SPY 20d return</div><div className="stat-v">{pct(r?.spyRoc20Pct, 1)}</div></div>
            </div>
            {r?.notes?.map((n: string) => <div key={n} className="warn-box">{n}</div>)}
            <DataLabel>Regime: risk-on allows full-size entries, neutral trades at 75% size, risk-off blocks new entries. Bars are daily SIP data (≥15 min delayed), using completed sessions only (as of {r?.asOf?.slice(0, 10) ?? 'n/a'}).</DataLabel>
          </div>
        )}
      </Card>
      {s && (
        <Card title={`Ranked opportunities (${s.candidates?.length ?? 0})`}>
          <div className="table-wrap">
            <table>
              <thead><tr><th>#</th><th>Symbol</th><th className="r">Score</th><th className="r">Price</th><th className="r">60d</th><th className="r">RSI</th><th className="r">ATR%</th><th className="r">Avg $ vol</th><th>Why</th></tr></thead>
              <tbody>
                {(s.candidates ?? []).map((c: any, i: number) => (
                  <tr key={c.symbol}>
                    <td className="muted">{i + 1}</td>
                    <td><b>{c.symbol}</b></td>
                    <td className="r"><Badge kind={c.score >= 65 ? 'ok' : c.score < 45 ? 'bad' : ''}>{c.score}</Badge></td>
                    <td className="r">{usd(c.features.price)}</td>
                    <td className="r">{pct(c.features.roc60 == null ? null : c.features.roc60 * 100, 1)}</td>
                    <td className="r">{num(c.features.rsi14, 0)}</td>
                    <td className="r">{pct(c.features.atrPct == null ? null : c.features.atrPct * 100, 1, false)}</td>
                    <td className="r">{c.features.avgDollarVolume20 ? `$${(c.features.avgDollarVolume20 / 1e6).toFixed(0)}M` : '—'}</td>
                    <td className="small muted">{c.reasons.join(' · ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {filtered.length > 0 && (
            <details style={{ marginTop: 10 }}>
              <summary className="muted small">{filtered.length} stocks filtered out (price, liquidity, history)</summary>
              <div className="small muted" style={{ marginTop: 6 }}>{filtered.map(([k, v]) => `${k}: ${v}`).join(' · ')}</div>
            </details>
          )}
          <DataLabel>Score is a deterministic 0–100 ranking (trend, relative strength vs SPY, volume, overbought and volatility penalties). A high score alone never triggers a trade: a deployed strategy must signal, then research, critic and risk checks must pass.</DataLabel>
        </Card>
      )}
      <Card title="Latest research notes">
        {!research.data?.research?.length ? (
          <Empty>The Research agent studies a stock only when a deployed strategy signals an entry.</Empty>
        ) : (
          <div className="list">
            {research.data.research.slice(0, 15).map((x) => {
              const n = JSON.parse(x.note ?? '{}');
              return (
                <div className="li" key={x.id}>
                  <div className="sym">{x.symbol}</div>
                  <div className="grow small">
                    <div className="row wrap" style={{ gap: 6 }}>{x.ai_used ? <Badge kind="ai">AI</Badge> : <Badge>rules</Badge>}<span className="muted">{ago(x.ts)} · confidence {Math.round((n.confidence ?? 0) * 100)}% · news {num(n.newsSentiment)}</span></div>
                    <div>{n.summary}</div>
                    {n.bearCase?.length > 0 && <div className="muted">Risks: {n.bearCase.join('; ')}</div>}
                    {n.dataGaps?.length > 0 && <div className="muted">Not analyzed: {n.dataGaps.join('; ')}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </>
  );
}

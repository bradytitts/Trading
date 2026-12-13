import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, DataLabel, Empty, Stat } from '../components/ui';
import { LineChart } from '../components/LineChart';
import { num, pct, signedUsd, tone, usd } from '../format';
import { Feed } from './shared';

export default function Performance() {
  const { mode } = useApp();
  const p = usePoll<any>(`/${mode}/performance`, 60_000);
  const snaps = usePoll<{ snapshots: { ts: string; equity: number }[] }>(`/${mode}/equity-snapshots`, 60_000);
  const m = p.data?.metrics;
  return (
    <>
      <div className="stats">
        <Stat label="Closed trades" value={m?.closedTrades ?? '—'} sub={m ? `${m.wins} wins · ${m.losses} losses` : undefined} />
        <Stat label="Win rate" value={m?.closedTrades ? pct(m.winRate * 100, 0, false) : '—'} />
        <Stat label="Realized P&L" value={signedUsd(m?.realizedPl)} toneClass={tone(m?.realizedPl)} />
        <Stat label="Profit factor" value={m?.profitFactor == null ? (m?.closedTrades ? '∞' : '—') : num(m.profitFactor)} />
        <Stat label="Avg win / loss" value={m?.closedTrades ? `${usd(m.avgWin, 0)} / ${usd(m.avgLoss, 0)}` : '—'} />
        <Stat label="Best / worst" value={m?.bestTrade != null ? `${signedUsd(m.bestTrade)}` : '—'} sub={m?.worstTrade != null ? signedUsd(m.worstTrade) : undefined} />
        <Stat label="Max drawdown" value={pct(m?.maxDrawdownPct, 2, false)} sub={m ? `over ${m.trackedDays} tracked days` : undefined} />
        <Stat label="Sharpe (daily)" value={m?.dailySharpe == null ? 'n/a' : num(m.dailySharpe)} sub={m?.dailySharpe == null ? 'needs ≥11 days of data' : 'annualized'} />
      </div>
      {m && m.closedTrades < 30 && <div className="warn-box">Only {m.closedTrades} closed trades: statistics on small samples are unreliable and mostly reflect luck.</div>}
      <Card title="Equity recorded by the app">
        <LineChart series={[{ points: (snaps.data?.snapshots ?? []).map((s) => ({ t: s.ts, v: s.equity })), color: '#3ddc97', label: 'Equity' }]} format={(v) => usd(v, 0)} baseline={p.data?.startingBalance} />
        <DataLabel>Snapshots taken each agent cycle from the broker account. Dashed line = configured starting balance.</DataLabel>
      </Card>
      <Card title="Strategy performance (live results)">
        {!p.data?.strategies?.length ? <Empty>No deployed or retired strategies yet.</Empty> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Strategy</th><th>Status</th><th className="r">Trades</th><th className="r">Win</th><th className="r">P&L</th><th className="r">PF</th><th className="r">Exp./trade</th><th className="r">Recent exp.</th><th className="r">Backtest exp.</th></tr></thead>
              <tbody>{p.data.strategies.map((s: any) => (
                <tr key={s.id}><td>{s.name}</td><td><Badge kind={s.status}>{s.status}</Badge></td><td className="r">{s.trades}</td><td className="r">{s.trades ? pct(s.winRate * 100, 0, false) : '—'}</td><td className={`r ${tone(s.totalPl)}`}>{signedUsd(s.totalPl)}</td><td className="r">{s.trades ? num(s.profitFactor) : '—'}</td><td className="r">{s.trades ? pct(s.expectancyPct) : '—'}</td><td className="r">{pct(s.recentExpectancyPct)}</td><td className="r">{pct(s.backtestExpectancyPct)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
        <DataLabel>Retirement rules: after 8+ trades with profit factor below 0.8, a loss above 2% of the starting balance, or recent results far below the backtest.</DataLabel>
      </Card>
      <Card title="P&L by symbol">
        {!p.data?.bySymbol?.length ? <Empty>No closed trades yet.</Empty> : (
          <div className="list">{p.data.bySymbol.map((s: any) => <div className="li" key={s.symbol}><div className="sym">{s.symbol}</div><div className="grow muted small">{s.n} trades</div><div className={`num ${tone(s.pl)}`}>{signedUsd(s.pl)}</div></div>)}</div>
        )}
      </Card>
      <Card title="Performance agent reports"><Feed messages={p.data?.reports ?? []} /></Card>
    </>
  );
}

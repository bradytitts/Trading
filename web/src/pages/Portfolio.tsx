import { useState } from 'react';
import { api } from '../api';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, ConfirmAction, DataLabel, Empty, ErrorBox, Stat } from '../components/ui';
import { num, pct, signedUsd, time, tone, usd } from '../format';

export default function Portfolio() {
  const { mode, status } = useApp();
  const configured = status?.modes[mode].configured;
  const acct = usePoll<any>(configured ? `/${mode}/account` : null, 15_000);
  const trades = usePoll<{ trades: any[] }>(`/${mode}/trades?status=open`, 15_000);
  const [closing, setClosing] = useState<any>(null);
  const a = acct.data?.account;
  const managed = new Map((trades.data?.trades ?? []).map((t) => [t.symbol, t]));
  return (
    <>
      <ErrorBox error={acct.error} />
      <div className="stats">
        <Stat label="Equity" value={usd(a?.equity)} />
        <Stat label="Cash" value={usd(a?.cash)} />
        <Stat label="Long market value" value={usd(a?.longMarketValue)} />
        <Stat label="Exposure" value={pct(acct.data?.derived?.exposurePct, 1, false)} />
        <Stat label="Account" value={a?.accountNumber ?? '—'} sub={a ? `${a.status}${a.patternDayTrader ? ' · PDT flagged' : ''}` : undefined} />
        <Stat label="Day trades (5d)" value={a?.daytradeCount ?? '—'} />
      </div>
      <Card title={`Positions (${acct.data?.positions?.length ?? 0})`}>
        {!acct.data?.positions?.length ? (
          <Empty>{configured ? 'No open positions.' : 'Not connected.'}</Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Symbol</th><th className="r">Qty</th><th className="r">Avg cost</th><th className="r">Price</th><th className="r">Value</th><th className="r">Unrealized</th><th>Stop / Target</th><th>Managed by</th><th></th></tr>
              </thead>
              <tbody>
                {acct.data.positions.map((p: any) => {
                  const t: any = managed.get(p.symbol);
                  return (
                    <tr key={p.symbol}>
                      <td><b>{p.symbol}</b>{p.side !== 'long' && <Badge kind="bad">{p.side}</Badge>}</td>
                      <td className="r">{num(p.qty, 4)}</td>
                      <td className="r">{usd(p.avgEntryPrice)}</td>
                      <td className="r">{usd(p.currentPrice)}</td>
                      <td className="r">{usd(p.marketValue)}</td>
                      <td className={`r ${tone(p.unrealizedPl)}`}>{signedUsd(p.unrealizedPl)}<div className="small">{pct(p.unrealizedPlpc * 100)}</div></td>
                      <td className="small">{t ? `${usd(t.stop_price)} / ${usd(t.target_price)}` : '—'}</td>
                      <td className="small">{t ? <>{t.strategy_name ?? 'strategy'}<div className="muted">since {time(t.entry_at)}</div></> : <span className="muted">not opened by app</span>}</td>
                      <td>{t && <button className="btn sm" onClick={() => setClosing(t)}>Close</button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <DataLabel>Positions and prices come directly from your Alpaca {mode} account. Positions not opened by the app are shown but never auto-managed.</DataLabel>
      </Card>
      {closing && (
        <ConfirmAction
          title={`Close ${closing.symbol}`}
          description={`Cancel ${closing.symbol}'s stop/target orders and sell ${closing.qty} shares at market in your ${mode.toUpperCase()} account.`}
          buttonLabel="Sell at market"
          run={(password) => api(`/${mode}/trades/${closing.id}/close`, { method: 'POST', body: { password } }).then((r: any) => { if (!r.ok) throw new Error(r.error ?? 'Close failed'); })}
          onDone={() => { acct.reload(); trades.reload(); }}
          onClose={() => setClosing(null)}
        />
      )}
    </>
  );
}

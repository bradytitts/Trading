import { useState } from 'react';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, DataLabel, Empty, ErrorBox, Modal } from '../components/ui';
import { num, pct, signedUsd, time, tone, usd } from '../format';
import { Feed } from './shared';

function TradeDetail({ mode, id, onClose }: { mode: string; id: string; onClose: () => void }) {
  const d = usePoll<any>(`/${mode}/trades/${id}`, 0);
  const t = d.data?.trade;
  const note = d.data?.research?.note ? JSON.parse(d.data.research.note) : null;
  return (
    <Modal title={t ? `${t.symbol} trade` : 'Trade'} onClose={onClose}>
      <ErrorBox error={d.error} />
      {t && (
        <div className="stack small">
          <div className="row wrap"><Badge kind={t.status}>{t.status}</Badge><Badge>LONG</Badge><Badge kind={mode === 'live' ? 'bad' : 'info'}>{mode.toUpperCase()}</Badge></div>
          <dl className="kv">
            <dt>Strategy</dt><dd>{t.strategy_name ?? '—'}</dd>
            <dt>Quantity</dt><dd>{num(t.qty, 4)}</dd>
            <dt>Planned entry</dt><dd>{usd(t.planned_entry)}</dd>
            <dt>Entry fill</dt><dd>{usd(t.entry_price)} · {time(t.entry_at)}</dd>
            <dt>Stop / target</dt><dd>{usd(t.stop_price)} / {usd(t.target_price)}</dd>
            <dt>Exit fill</dt><dd>{usd(t.exit_price)} · {time(t.exit_at)}</dd>
            <dt>Exit reason</dt><dd>{t.exit_reason ?? '—'}</dd>
            <dt>Realized P&L</dt><dd className={tone(t.realized_pl)}>{signedUsd(t.realized_pl)} ({pct(t.realized_plpc == null ? null : t.realized_plpc * 100)})</dd>
            <dt>Max hold</dt><dd>{t.max_hold_days ?? '—'} trading days</dd>
          </dl>
          <h3>Reasoning</h3>
          <pre>{t.reasoning}</pre>
          {note && (<><h3>Research note ({note.source})</h3><div>{note.summary}</div>{note.bullCase?.length > 0 && <div className="pos">+ {note.bullCase.join(' · ')}</div>}{note.bearCase?.length > 0 && <div className="neg">− {note.bearCase.join(' · ')}</div>}</>)}
          <h3>Orders</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Purpose</th><th>Side</th><th>Type</th><th className="r">Qty</th><th className="r">Fill</th><th>Status</th><th>Time</th></tr></thead>
              <tbody>{(d.data.orders ?? []).map((o: any) => (
                <tr key={o.id}><td>{o.leg ?? o.purpose}</td><td>{o.side}</td><td>{o.type}{o.stop_price ? ` @${o.stop_price}` : o.limit_price ? ` @${o.limit_price}` : ''}</td><td className="r">{num(o.qty, 4)}</td><td className="r">{o.filled_qty ? `${num(o.filled_qty, 4)} @ ${usd(o.filled_avg_price)}` : '—'}</td><td><Badge kind={o.status}>{o.status}</Badge>{o.error && <div className="neg">{o.error}</div>}</td><td className="small">{time(o.filled_at ?? o.submitted_at ?? o.created_at)}</td></tr>
              ))}</tbody>
            </table>
          </div>
          <h3>Agent decisions in this cycle</h3>
          <Feed messages={d.data.messages ?? []} />
        </div>
      )}
    </Modal>
  );
}

export default function TradeHistory() {
  const { mode, status } = useApp();
  const [tab, setTab] = useState<'trades' | 'orders' | 'fills'>('trades');
  const [filter, setFilter] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const trades = usePoll<{ trades: any[] }>(tab === 'trades' ? `/${mode}/trades${filter ? `?status=${filter}` : ''}` : null, 20_000);
  const orders = usePoll<{ orders: any[] }>(tab === 'orders' ? `/${mode}/orders` : null, 20_000);
  const fills = usePoll<{ activities: any[] }>(tab === 'fills' && status?.modes[mode].configured ? `/${mode}/activities` : null, 60_000);
  return (
    <>
      <div className="row wrap">
        <div className="seg">
          {(['trades', 'orders', 'fills'] as const).map((k) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{k === 'fills' ? 'Broker fills' : k[0].toUpperCase() + k.slice(1)}</button>)}
        </div>
        {tab === 'trades' && (
          <div className="seg">
            {['', 'open', 'pending', 'closed', 'cancelled'].map((s) => <button key={s} className={filter === s ? 'on' : ''} onClick={() => setFilter(s)}>{s || 'all'}</button>)}
          </div>
        )}
      </div>
      {tab === 'trades' && (
        <Card title="Trades">
          <ErrorBox error={trades.error} />
          {!trades.data?.trades?.length ? <Empty>No trades recorded in {mode} mode yet.</Empty> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Symbol</th><th>Status</th><th className="r">Qty</th><th className="r">Entry</th><th className="r">Exit</th><th className="r">Realized P&L</th><th>Strategy</th><th>Opened</th><th>Closed</th></tr></thead>
                <tbody>{trades.data.trades.map((t) => (
                  <tr key={t.id} className="click" onClick={() => setSel(t.id)}>
                    <td><b>{t.symbol}</b> <span className="muted small">long</span></td>
                    <td><Badge kind={t.status}>{t.status}</Badge></td>
                    <td className="r">{num(t.qty, 4)}</td>
                    <td className="r">{usd(t.entry_price ?? t.planned_entry)}{t.entry_price == null && <div className="muted small">planned</div>}</td>
                    <td className="r">{usd(t.exit_price)}</td>
                    <td className={`r ${tone(t.realized_pl)}`}>{signedUsd(t.realized_pl)}</td>
                    <td className="small">{t.strategy_name ?? '—'}</td>
                    <td className="small">{time(t.entry_at ?? t.created_at)}</td>
                    <td className="small">{time(t.exit_at)}{t.exit_reason && <div className="muted">{t.exit_reason}</div>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
          <DataLabel>Tap a trade for full reasoning, research, orders and agent decisions.</DataLabel>
        </Card>
      )}
      {tab === 'orders' && (
        <Card title="Orders sent by the app">
          {!orders.data?.orders?.length ? <Empty>No orders yet.</Empty> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Created</th><th>Symbol</th><th>Side</th><th>Type</th><th>Purpose</th><th className="r">Qty</th><th className="r">Filled</th><th>Status</th><th>Client ID</th></tr></thead>
                <tbody>{orders.data.orders.map((o) => (
                  <tr key={o.id}><td className="small">{time(o.created_at)}</td><td><b>{o.symbol}</b></td><td>{o.side}</td><td>{o.type}{o.order_class === 'bracket' ? ' (bracket)' : ''}</td><td>{o.leg ?? o.purpose}</td><td className="r">{num(o.qty, 4)}</td><td className="r">{o.filled_qty ? `${num(o.filled_qty, 4)} @ ${usd(o.filled_avg_price)}` : '—'}</td><td><Badge kind={o.status}>{o.status}</Badge>{o.error && <div className="neg small">{o.error}</div>}</td><td className="small muted mono">{o.client_order_id}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {tab === 'fills' && (
        <Card title="Broker fill history (from Alpaca)">
          <ErrorBox error={fills.error} />
          {!fills.data?.activities?.length ? <Empty>{status?.modes[mode].configured ? 'No fills reported by Alpaca.' : 'Not connected.'}</Empty> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Time</th><th>Symbol</th><th>Side</th><th className="r">Qty</th><th className="r">Price</th><th>Type</th></tr></thead>
                <tbody>{fills.data.activities.map((a) => <tr key={a.id}><td className="small">{time(a.time)}</td><td><b>{a.symbol}</b></td><td>{a.side}</td><td className="r">{num(a.qty, 4)}</td><td className="r">{usd(a.price)}</td><td>{a.type}</td></tr>)}</tbody>
              </table>
            </div>
          )}
          <DataLabel>Every fill in the account, including trades made outside the app.</DataLabel>
        </Card>
      )}
      {sel && <TradeDetail mode={mode} id={sel} onClose={() => setSel(null)} />}
    </>
  );
}

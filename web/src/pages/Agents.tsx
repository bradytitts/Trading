import { useState } from 'react';
import { useApp } from '../context';
import { usePoll } from '../hooks';
import { Badge, Card, RunCycleButtons } from '../components/ui';
import { ago, time } from '../format';
import { Feed, type AgentMsg } from './shared';

export default function Agents() {
  const { mode, status, reloadStatus } = useApp();
  const [sel, setSel] = useState<string>('');
  const agents = usePoll<{ agents: any[]; running: any; aiAvailable: boolean }>(`/${mode}/agents`, 10_000);
  const feed = usePoll<{ messages: AgentMsg[] }>(`/${mode}/agents/messages?limit=150${sel ? `&agent=${sel}` : ''}`, 8_000);
  const cycles = usePoll<{ cycles: any[] }>(`/${mode}/cycles`, 15_000);
  return (
    <>
      <Card
        title={<span className="row">AI agents {agents.data?.running && <Badge kind="running">{agents.data.running.kind} cycle running</Badge>}</span>}
        right={status?.modes[mode].configured && <RunCycleButtons mode={mode} kinds={['full', 'monitor', 'develop']} onStarted={reloadStatus} />}
      >
        {agents.data && !agents.data.aiAvailable && (
          <div className="warn-box" style={{ marginBottom: 10 }}>OpenAI key not configured: Research, Strategy, Critic, Portfolio review and Performance reports use rule-based fallbacks (labelled “rules”). Trades without AI review are sized at 50%.</div>
        )}
        <div className="agents-grid">
          {(agents.data?.agents ?? []).map((a) => {
            const counts = Object.fromEntries((a.counts ?? []).map((c: any) => [c.kind, c.n]));
            return (
              <div key={a.id} className={`agent-card ${sel === a.id ? 'sel' : ''}`} onClick={() => setSel(sel === a.id ? '' : a.id)}>
                <div className="row between"><b>{a.name}</b><span className="muted small">{a.last ? ago(a.last.ts) : 'idle'}</span></div>
                <div className="muted small">{a.role}</div>
                {a.last && <div className="small" style={{ marginTop: 6, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{a.last.summary}</div>}
                <div className="row wrap small" style={{ marginTop: 6, gap: 4 }}>
                  {Object.entries(counts).map(([k, n]) => <Badge key={k} kind={k}>{k} {String(n)}</Badge>)}
                </div>
              </div>
            );
          })}
        </div>
        <div className="muted small" style={{ marginTop: 8 }}>Counts cover the last 7 days. Tap an agent to filter the log.</div>
      </Card>
      <Card title={sel ? `Activity: ${sel}` : 'Shared agent log'} right={sel && <button className="btn sm" onClick={() => setSel('')}>Show all</button>}>
        <Feed messages={feed.data?.messages ?? []} />
      </Card>
      <Card title="Cycles">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Started</th><th>Type</th><th>Status</th><th>Summary</th></tr></thead>
            <tbody>
              {(cycles.data?.cycles ?? []).map((c) => (
                <tr key={c.id}>
                  <td className="small">{time(c.started_at)}</td>
                  <td>{c.kind}</td>
                  <td><Badge kind={c.status === 'completed' ? 'ok' : c.status}>{c.status}</Badge></td>
                  <td className="small">{c.error ? <span className="neg">{c.error}</span> : c.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}

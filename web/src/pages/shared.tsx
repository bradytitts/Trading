import { Link } from 'react-router-dom';
import { Badge } from '../components/ui';
import { ago } from '../format';

export interface AgentMsg {
  id: number;
  ts: string;
  agent: string;
  kind: string;
  symbol: string | null;
  summary: string;
  payload: string | null;
  ai_used: number;
}

export function Feed({ messages, compact = false }: { messages: AgentMsg[]; compact?: boolean }) {
  if (!messages.length) return <div className="empty">No agent activity recorded yet. Turn on autopilot or run a cycle.</div>;
  return (
    <div className="list feed">
      {messages.map((m) => (
        <div className="li" key={m.id}>
          <div className="agent">{m.agent}</div>
          <div className="grow">
            <div className="row wrap" style={{ gap: 6, marginBottom: 2 }}>
              <Badge kind={m.kind}>{m.kind}</Badge>
              {m.ai_used ? <Badge kind="ai">AI</Badge> : null}
              {m.symbol && <b>{m.symbol}</b>}
              <span className="muted small">{ago(m.ts)}</span>
            </div>
            <div style={compact ? { display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' } : undefined}>{m.summary}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

export function RegimeBadge({ label }: { label: string | undefined }) {
  if (!label) return <Badge>unknown</Badge>;
  const k = label === 'risk_on' ? 'ok' : label === 'risk_off' ? 'bad' : 'warn';
  return <Badge kind={k}>{label.replace('_', '-')}</Badge>;
}

export function MoreLink({ to, children = 'View all →' }: { to: string; children?: string }) {
  return <Link to={to} className="small">{children}</Link>;
}

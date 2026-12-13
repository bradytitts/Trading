import { type ReactNode, useState } from 'react';
import { api } from '../api';

export function Card({ title, right, children, className = '' }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || right) && (
        <header className="card-h">
          <h2>{title}</h2>
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, sub, toneClass = '' }: { label: string; value: ReactNode; sub?: ReactNode; toneClass?: string }) {
  return (
    <div className="stat">
      <div className="stat-l">{label}</div>
      <div className={`stat-v ${toneClass}`}>{value}</div>
      {sub !== undefined && <div className={`stat-s ${toneClass}`}>{sub}</div>}
    </div>
  );
}

export function Badge({ children, kind = '' }: { children: ReactNode; kind?: string }) {
  return <span className={`badge ${kind}`}>{children}</span>;
}

export function ErrorBox({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return <div className="error-box">⚠ {error}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Loading() {
  return <div className="empty">Loading…</div>;
}

export function Meter({ label, value, max, unit = '%', invert = false }: { label: string; value: number | null | undefined; max: number; unit?: string; invert?: boolean }) {
  const v = value ?? 0;
  const ratio = max > 0 ? Math.min(1, v / max) : 0;
  const cls = ratio >= 1 ? 'bad' : ratio >= 0.75 ? 'warn' : 'ok';
  return (
    <div className="meter">
      <div className="meter-top">
        <span>{label}</span>
        <span className={invert ? '' : cls}>
          {value === null || value === undefined ? 'unavailable' : `${v.toFixed(2)}${unit}`} / {max}
          {unit}
        </span>
      </div>
      <div className="meter-bar">
        <div className={`meter-fill ${cls}`} style={{ width: `${ratio * 100}%` }} />
      </div>
    </div>
  );
}

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header className="card-h">
          <h2>{title}</h2>
          <button className="btn ghost sm" onClick={onClose}>
            ✕
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

/** A confirmation dialog that requires the app password (and optionally typed text). */
export function ConfirmAction({
  title, description, confirmText, buttonLabel, danger = true, run, onDone, onClose,
}: {
  title: string;
  description: ReactNode;
  confirmText?: string;
  buttonLabel: string;
  danger?: boolean;
  run: (password: string, typed: string) => Promise<unknown>;
  onDone?: (r: unknown) => void;
  onClose: () => void;
}) {
  const [password, setPassword] = useState('');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = password.length > 0 && (!confirmText || typed === confirmText);
  return (
    <Modal title={title} onClose={onClose}>
      <div className="stack">
        <div className="muted">{description}</div>
        {confirmText && (
          <label className="field">
            <span>
              Type <b>{confirmText}</b> to confirm
            </span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoCapitalize="characters" autoCorrect="off" />
          </label>
        )}
        <label className="field">
          <span>App password</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        <ErrorBox error={err} />
        <button
          className={`btn ${danger ? 'danger' : 'primary'}`}
          disabled={!ok || busy}
          onClick={async () => {
            setBusy(true);
            setErr(null);
            try {
              const r = await run(password, typed);
              onDone?.(r);
              onClose();
            } catch (e) {
              setErr((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Working…' : buttonLabel}
        </button>
      </div>
    </Modal>
  );
}

export function RunCycleButtons({ mode, onStarted, kinds = ['full', 'monitor'] }: { mode: string; onStarted?: () => void; kinds?: ('full' | 'monitor' | 'develop')[] }) {
  const [msg, setMsg] = useState<string | null>(null);
  const labels = { full: 'Run full cycle', monitor: 'Check positions', develop: 'Run strategy lab' };
  return (
    <div className="row wrap">
      {kinds.map((k) => (
        <button
          key={k}
          className="btn sm"
          onClick={async () => {
            setMsg(null);
            try {
              await api(`/${mode}/cycles/run`, { method: 'POST', body: { kind: k } });
              setMsg(`${labels[k]} started — watch the AI Agents feed.`);
              onStarted?.();
            } catch (e) {
              setMsg((e as Error).message);
            }
          }}
        >
          ▶ {labels[k]}
        </button>
      ))}
      {msg && <span className="muted small">{msg}</span>}
    </div>
  );
}

export function DataLabel({ children }: { children: ReactNode }) {
  return <div className="data-label">{children}</div>;
}

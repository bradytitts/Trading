import { useEffect, useState } from 'react';
import { NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { api, ApiError, setToken, setUnauthorizedHandler, type Mode } from './api';
import { Ctx, type StatusData } from './context';
import { usePoll } from './hooks';
import { Modal } from './components/ui';
import Dashboard from './pages/Dashboard';
import Portfolio from './pages/Portfolio';
import Scanner from './pages/Scanner';
import Agents from './pages/Agents';
import Strategies from './pages/Strategies';
import Backtesting from './pages/Backtesting';
import Search from './pages/Search';
import TradeHistory from './pages/TradeHistory';
import Risk from './pages/Risk';
import Performance from './pages/Performance';
import Settings from './pages/Settings';

const NAV = [
  { to: '/', label: 'Dashboard', icon: '◧' },
  { to: '/portfolio', label: 'Portfolio', icon: '◐' },
  { to: '/scanner', label: 'Stock Scanner', icon: '⌕' },
  { to: '/agents', label: 'AI Agents', icon: '✦' },
  { to: '/strategies', label: 'Strategies', icon: '◇' },
  { to: '/backtesting', label: 'Backtesting', icon: '⟲' },
  { to: '/search', label: 'Strategy Search', icon: '⌖' },
  { to: '/trades', label: 'Trade History', icon: '☰' },
  { to: '/risk', label: 'Risk Management', icon: '⛨' },
  { to: '/performance', label: 'Performance', icon: '↗' },
  { to: '/settings', label: 'Settings', icon: '⚙' },
];
const BOTTOM = ['/', '/portfolio', '/agents', '/trades'];

function Login({ onDone, notice }: { onDone: () => void; notice: string | null }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(notice);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState<string>('…');
  useEffect(() => {
    api<{ version: string }>('/ping').then((r) => setVersion(r.version)).catch(() => setVersion('server not reachable'));
  }, []);
  return (
    <div className="login">
      <form
        className="card login-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            const r = await api<{ token: string }>('/auth/login', { method: 'POST', body: { password: pw } });
            if (!r.token) throw new Error('Server is running an old version (no login token). Redeploy the latest commit on Railway.');
            setToken(r.token);
            // Confirm the session works before leaving the login screen, so a problem shows an error instead of a loop.
            try {
              await api('/status');
            } catch (e3) {
              throw new Error(`Password accepted, but the session check failed: ${(e3 as Error).message}`);
            }
            onDone();
          } catch (e2) {
            setErr((e2 as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="brand big">
          <img src="/icon.svg" alt="" /> AI Trading Lab
        </div>
        <label className="field">
          <span>Password</span>
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus autoComplete="current-password" />
        </label>
        {err && <div className="error-box">⚠ {err}</div>}
        <button className="btn primary" disabled={busy || !pw}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p className="muted small">This is the APP_PASSWORD you set on your server.</p>
        <p className="muted small">Server version: {version}</p>
      </form>
    </div>
  );
}

function EmergencyButton({ mode, onDone }: { mode: Mode; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button className="btn danger sm estop" onClick={() => setOpen(true)} title="Emergency stop">
        ■ STOP
      </button>
      {open && (
        <Modal title={`Emergency stop — ${mode.toUpperCase()}`} onClose={() => { setOpen(false); setResult(null); }}>
          <div className="stack">
            <p>
              This immediately <b>blocks all new orders</b>, turns autopilot off and <b>cancels open buy orders</b> in your {mode} account.
            </p>
            <p className="muted">It does NOT sell your existing positions, and keeps their protective stop orders. Selling everything is a separate action on the Risk page.</p>
            {result ? (
              <div className="ok-box">{result}</div>
            ) : (
              <button
                className="btn danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const r = await api<{ cancelled: string[]; errors: string[] }>(`/${mode}/emergency-stop`, { method: 'POST', body: { reason: 'Emergency stop pressed in app' } });
                    setResult(`Stopped. Cancelled ${r.cancelled.length} open entry order(s).${r.errors.length ? ` Errors: ${r.errors.join('; ')}` : ''}`);
                    onDone();
                  } catch (e) {
                    setResult(`Error: ${(e as Error).message}`);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? 'Stopping…' : 'STOP TRADING NOW'}
              </button>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

function ModeSwitch({ mode, setMode }: { mode: Mode; setMode: (m: Mode) => void }) {
  const [confirmLive, setConfirmLive] = useState(false);
  return (
    <>
      <div className="mode-switch" role="tablist">
        <button className={mode === 'paper' ? 'on paper' : ''} onClick={() => setMode('paper')}>PAPER</button>
        <button className={mode === 'live' ? 'on live' : ''} onClick={() => (mode === 'live' ? null : setConfirmLive(true))}>LIVE</button>
      </div>
      {confirmLive && (
        <Modal title="View LIVE account?" onClose={() => setConfirmLive(false)}>
          <div className="stack">
            <p>You are switching the screen to your <b>real-money</b> Alpaca account.</p>
            <p className="muted">Switching the view does not turn anything on. Live trading stays locked until you complete activation in Settings. Paper and live data are kept completely separate.</p>
            <button className="btn live-btn" onClick={() => { setMode('live'); setConfirmLive(false); }}>Show LIVE account</button>
          </div>
        </Modal>
      )}
    </>
  );
}

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mode, setModeState] = useState<Mode>(() => (localStorage.getItem('atl-mode') === 'live' ? 'live' : 'paper'));
  const [menuOpen, setMenuOpen] = useState(false);
  const loc = useLocation();
  const setMode = (m: Mode) => {
    setModeState(m);
    localStorage.setItem('atl-mode', m);
  };
  useEffect(() => {
    setUnauthorizedHandler(() => setAuthed(false));
    let cancelled = false;
    const check = (attempt: number) => {
      api('/status')
        .then(() => !cancelled && setAuthed(true))
        .catch((e) => {
          if (cancelled) return;
          if (e instanceof ApiError && e.status === 401) return setAuthed(false);
          // Server restarting or unreachable: don't throw the user back to login; retry.
          if (attempt < 10) setTimeout(() => check(attempt + 1), 3000);
          else { setNotice(`Can't reach the server: ${(e as Error).message}`); setAuthed(false); }
        });
    };
    check(0);
    return () => { cancelled = true; };
  }, []);
  useEffect(() => setMenuOpen(false), [loc.pathname]);
  const { data: status, reload } = usePoll<StatusData>(authed ? '/status' : null, 10_000);

  if (authed === null) return <div className="empty">Connecting to server…</div>;
  if (!authed) return <Login notice={notice} onDone={() => { setNotice(null); setAuthed(true); }} />;

  const ms = status?.modes[mode];
  const live = mode === 'live';
  return (
    <Ctx.Provider value={{ mode, setMode, status, reloadStatus: reload }}>
      <div className={`app ${live ? 'is-live' : 'is-paper'}`}>
        <div className={`mode-banner ${mode}`}>
          {live ? '● LIVE — REAL MONEY' : '● PAPER — SIMULATED MONEY'}
          {live && status && <span className="banner-sub">{status.live.gate.allowed ? 'Live trading ENABLED' : 'Live orders locked'}</span>}
          {ms?.halt.emergency && <span className="banner-sub">EMERGENCY STOP ACTIVE</span>}
          {ms?.halt.riskHalt && <span className="banner-sub">RISK HALT: {ms.halt.riskHalt.type.replace('_', ' ')}</span>}
        </div>
        <header className="topbar">
          <button className="btn ghost sm menu-btn" onClick={() => setMenuOpen((x) => !x)} aria-label="Menu">☰</button>
          <div className="brand"><img src="/icon.svg" alt="" /> <span className="brand-name">AI Trading Lab</span></div>
          <div className="topbar-right">
            <ModeSwitch mode={mode} setMode={setMode} />
            <EmergencyButton mode={mode} onDone={reload} />
          </div>
        </header>
        <div className="body">
          <nav className={`sidenav ${menuOpen ? 'open' : ''}`}>
            {NAV.map((n) => (
              <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => (isActive ? 'active' : '')}>
                <span className="nav-i">{n.icon}</span> {n.label}
              </NavLink>
            ))}
            <div className="nav-foot muted small">
              {status ? (
                <>
                  <div>AI agents: {status.ai.available ? `on (${status.ai.model})` : 'off — rules only'}</div>
                  <div>Quotes: {status.data.realtimeFeed.toUpperCase()} real-time</div>
                </>
              ) : null}
            </div>
          </nav>
          {menuOpen && <div className="nav-scrim" onClick={() => setMenuOpen(false)} />}
          <main className="main">
            {status && !ms?.configured && (
              <div className="warn-box">
                Alpaca {mode} API keys are not set up yet, so there is no {mode} account data. Open <NavLink to="/settings">Settings → Setup</NavLink> for step-by-step instructions.
              </div>
            )}
            <Routes>
              <Route path="/" element={<Dashboard />} />
              <Route path="/portfolio" element={<Portfolio />} />
              <Route path="/scanner" element={<Scanner />} />
              <Route path="/agents" element={<Agents />} />
              <Route path="/strategies" element={<Strategies />} />
              <Route path="/backtesting" element={<Backtesting />} />
              <Route path="/search" element={<Search />} />
              <Route path="/trades" element={<TradeHistory />} />
              <Route path="/risk" element={<Risk />} />
              <Route path="/performance" element={<Performance />} />
              <Route path="/settings" element={<Settings onLogout={() => setAuthed(false)} />} />
            </Routes>
          </main>
        </div>
        <nav className="bottomnav">
          {NAV.filter((n) => BOTTOM.includes(n.to)).map((n) => (
            <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => (isActive ? 'active' : '')}>
              <span className="nav-i">{n.icon}</span>
              <span>{n.label.split(' ')[0]}</span>
            </NavLink>
          ))}
          <button className={menuOpen ? 'active' : ''} onClick={() => setMenuOpen((x) => !x)}>
            <span className="nav-i">⋯</span>
            <span>More</span>
          </button>
        </nav>
      </div>
    </Ctx.Provider>
  );
}

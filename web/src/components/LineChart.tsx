import { useMemo, useState } from 'react';

export interface Series {
  points: { t: string; v: number }[];
  color: string;
  label: string;
}

/** Lightweight responsive SVG line chart. Gaps (null values) are skipped, never interpolated from invented data. */
export function LineChart({ series, height = 180, format = (v: number) => v.toFixed(2), baseline }: { series: Series[]; height?: number; format?: (v: number) => string; baseline?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 600;
  const H = height;
  const pad = { l: 8, r: 8, t: 10, b: 18 };
  const all = series.flatMap((s) => s.points);
  const { minV, maxV, minT, maxT } = useMemo(() => {
    const vs = all.map((p) => p.v).concat(baseline !== undefined ? [baseline] : []);
    const ts = all.map((p) => Date.parse(p.t));
    let minV = Math.min(...vs), maxV = Math.max(...vs);
    if (minV === maxV) { minV -= 1; maxV += 1; }
    const padV = (maxV - minV) * 0.08;
    return { minV: minV - padV, maxV: maxV + padV, minT: Math.min(...ts), maxT: Math.max(...ts) };
  }, [all, baseline]);
  if (all.length < 2) return <div className="empty">Not enough data points yet to draw a chart.</div>;
  const x = (t: string) => pad.l + ((Date.parse(t) - minT) / Math.max(1, maxT - minT)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - minV) / (maxV - minV)) * (H - pad.t - pad.b);
  const main = series[0].points;
  const hp = hover !== null ? main[hover] : null;
  return (
    <div className="chart">
      {hp && (
        <div className="chart-tip">
          <b>{format(hp.v)}</b> <span className="muted">{new Date(hp.t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
        </div>
      )}
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        style={{ width: '100%', height: H }}
        onPointerMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const fx = ((e.clientX - r.left) / r.width) * W;
          let best = 0, bd = Infinity;
          main.forEach((p, i) => { const d = Math.abs(x(p.t) - fx); if (d < bd) { bd = d; best = i; } });
          setHover(best);
        }}
        onPointerLeave={() => setHover(null)}
      >
        {baseline !== undefined && <line x1={pad.l} x2={W - pad.r} y1={y(baseline)} y2={y(baseline)} stroke="#3a4656" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />}
        {series.map((s) => (
          <polyline key={s.label} fill="none" stroke={s.color} strokeWidth={2} vectorEffect="non-scaling-stroke" points={s.points.map((p) => `${x(p.t)},${y(p.v)}`).join(' ')} />
        ))}
        {hp && <line x1={x(hp.t)} x2={x(hp.t)} y1={pad.t} y2={H - pad.b} stroke="#8899aa" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
        <text x={pad.l} y={H - 4} fill="#7d8a99" fontSize="11">{new Date(minT).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</text>
        <text x={W - pad.r} y={H - 4} fill="#7d8a99" fontSize="11" textAnchor="end">{new Date(maxT).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</text>
      </svg>
      {series.length > 1 && (
        <div className="legend">
          {series.map((s) => (
            <span key={s.label}><i style={{ background: s.color }} /> {s.label}</span>
          ))}
        </div>
      )}
      <div className="chart-range muted small">
        {format(maxV)} – {format(minV)}
      </div>
    </div>
  );
}

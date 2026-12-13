import { useLayoutEffect, useRef, useState } from 'react';

export interface Bar { key: string; label: string; value: number }

const HEIGHT = 180;
const PAD = { top: 10, right: 8, bottom: 24, left: 56 };

/** Round numbers for the value axis: 0 and up to three steps of 1, 2 or 5 × 10^n. */
function ticks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw)!;
  const top = Math.ceil(max / step) * step;
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
}

/** Path for a bar with 4px rounded top corners and a square base on the baseline. */
function barPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** One series of bars over time, with a tooltip on hover or focus. */
export function BarChart({ bars, format, label }: { bars: Bar[]; format: (n: number) => string; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(240, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const t = ticks(Math.max(0, ...bars.map((b) => b.value)));
  const top = t.at(-1)!;
  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const slot = plotW / bars.length;
  const gap = Math.max(2, slot * 0.25);
  const barW = Math.max(1, slot - gap);
  const y = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const every = Math.ceil(bars.length / Math.max(1, Math.floor(plotW / 70)));
  const shown = hover != null ? bars[hover] : null;

  return (
    <div className="sw-chart" ref={box} onMouseLeave={() => setHover(null)}>
      <svg width={width} height={HEIGHT} role="img" aria-label={label}>
        {t.map((v) => (
          <g key={v}>
            <line className="grid" x1={PAD.left} x2={width - PAD.right} y1={y(v)} y2={y(v)} />
            <text className="axis" x={PAD.left - 8} y={y(v)} dy="0.32em" textAnchor="end">{format(v)}</text>
          </g>
        ))}
        {bars.map((b, i) => {
          const x = PAD.left + i * slot + gap / 2;
          const h = PAD.top + plotH - y(b.value);
          return (
            <g key={b.key} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} tabIndex={0}
              aria-label={`${b.label}: ${format(b.value)}`}>
              <rect className="hit" x={PAD.left + i * slot} y={PAD.top} width={slot} height={plotH} />
              {b.value > 0 && <path className={hover === i ? 'bar on' : 'bar'} d={barPath(x, y(b.value), barW, Math.max(h, 2))} />}
              {(i % every === 0) && (
                <text className="axis" x={x + barW / 2} y={HEIGHT - 6} textAnchor="middle">{b.label}</text>
              )}
            </g>
          );
        })}
        <line className="base" x1={PAD.left} x2={width - PAD.right} y1={y(0)} y2={y(0)} />
      </svg>
      {shown && (
        <div className="sw-tooltip" style={{ left: Math.min(width - 150, Math.max(0, PAD.left + hover! * slot + slot / 2 - 60)), top: Math.max(0, y(shown.value) - 52) }}>
          <div className="sw-muted">{shown.label}</div>
          <strong>{format(shown.value)}</strong>
        </div>
      )}
    </div>
  );
}

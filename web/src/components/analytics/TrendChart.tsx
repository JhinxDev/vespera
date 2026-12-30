import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { formatCompact, formatNumber } from "../../format";

export interface TrendPoint {
  key: string;
  label: string;
  value: number;
  /** Nothing has been counted for this period yet. A bar chart draws an outline instead of a gap. */
  missing?: boolean;
}

interface Props {
  points: TrendPoint[];
  /** Bars for what was added in a period, a line for a running total. */
  shape: "bars" | "line";
  unit: string;
  label: string;
}

const HEIGHT = 220;
const LEFT = 48;
const TOP = 12;
const BOTTOM = 26;
const PLOT = HEIGHT - TOP - BOTTOM;
const SERIES = "var(--accent-primary)";
const EMPTY_BAR = 40;

/** The next round number above the largest value, so the three grid lines read easily. */
function ceiling(max: number): number {
  if (max <= 4) return 4;
  const step = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 4, 6, 8, 10].find(f => f * step >= max) ?? 10) * step;
}

function barPath(x: number, y: number, width: number, height: number): string {
  const r = Math.min(4, width / 2, height);
  return `M${x} ${y + height}V${y + r}q0 ${-r} ${r} ${-r}h${width - 2 * r}q${r} 0 ${r} ${r}V${y + height}`;
}

/** Drawn at its real size, so the labels stay readable on a phone. */
export function TrendChart({ points, shape, unit, label }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, []);

  const top = ceiling(Math.max(0, ...points.map(p => p.value)));
  const slot = (width - LEFT) / Math.max(1, points.length);
  const x = (i: number) => LEFT + (i + 0.5) * slot;
  const y = (value: number) => TOP + PLOT - (value / top) * PLOT;
  const every = Math.max(1, Math.ceil(points.length / Math.max(1, Math.floor((width - LEFT) / 64))));
  const shown = picked !== null && points[picked] ? picked : null;
  const barWidth = Math.max(2, Math.min(32, slot - 2));
  const last = points.length - 1;
  const lastMissing = shape === "bars" && Boolean(points[last]?.missing);
  // "No data yet" is wider than a date, so the date next to it gives way.
  const labelled = (i: number) => (last - i) % every === 0 && !(lastMissing && i < last && x(i) > width - 96);

  function point(event: PointerEvent<HTMLDivElement>) {
    const offset = event.clientX - event.currentTarget.getBoundingClientRect().left - LEFT;
    setPicked(Math.min(points.length - 1, Math.max(0, Math.floor(offset / slot))));
  }

  function step(event: KeyboardEvent) {
    const move = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!move) return;
    event.preventDefault();
    setPicked(current => Math.min(points.length - 1, Math.max(0, (current ?? (move > 0 ? -1 : points.length)) + move)));
  }

  return (
    <div
      ref={box}
      role="group"
      aria-label={`${label}. Use the left and right arrow keys to read each period.`}
      tabIndex={0}
      className="relative w-full min-w-0 touch-pan-y rounded-lg"
      style={{ height: HEIGHT }}
      onPointerMove={point}
      onPointerDown={point}
      onPointerLeave={() => setPicked(null)}
      onBlur={() => setPicked(null)}
      onKeyDown={step}
    >
      {width > 0 && (
        <svg width={width} height={HEIGHT} aria-hidden="true" className="block text-xs tabular-nums">
          {[0, 0.5, 1].map(share => (
            <g key={share}>
              <line x1={LEFT} x2={width} y1={y(top * share)} y2={y(top * share)} stroke="var(--border-subtle)" />
              <text x={LEFT - 8} y={y(top * share) + 4} textAnchor="end" fill="var(--text-muted)">
                {formatCompact(top * share)}
              </text>
            </g>
          ))}
          {points.map((p, i) => {
            if (!labelled(i)) return null;
            const atEnd = lastMissing && i === last;
            return (
              <text
                key={p.key}
                x={atEnd ? width : Math.min(x(i), width - 24)}
                y={HEIGHT - 6}
                textAnchor={atEnd ? "end" : "middle"}
                fill="var(--text-muted)"
              >
                {atEnd ? "No data yet" : p.label}
              </text>
            );
          })}
          {shape === "bars" ? (
            points.map((p, i) =>
              p.missing ? (
                <path
                  key={p.key}
                  d={barPath(x(i) - barWidth / 2, TOP + PLOT - EMPTY_BAR, barWidth, EMPTY_BAR)}
                  fill="none"
                  stroke="var(--text-muted)"
                  strokeDasharray="3 3"
                />
              ) : (
                p.value > 0 && (
                  <path
                    key={p.key}
                    d={barPath(x(i) - barWidth / 2, y(p.value), barWidth, TOP + PLOT - y(p.value))}
                    fill={SERIES}
                    fillOpacity={shown === null || shown === i ? 1 : 0.45}
                  />
                )
              ),
            )
          ) : (
            <>
              <polyline
                fill="none"
                stroke={SERIES}
                strokeWidth="2"
                strokeLinejoin="round"
                points={points.map((p, i) => `${x(i)},${y(p.value)}`).join(" ")}
              />
              {points.length === 1 && <circle cx={x(0)} cy={y(points[0].value)} r="4" fill={SERIES} />}
              {shown !== null && (
                <>
                  <line x1={x(shown)} x2={x(shown)} y1={TOP} y2={TOP + PLOT} stroke="var(--border-strong)" />
                  <circle cx={x(shown)} cy={y(points[shown].value)} r="4" fill={SERIES} stroke="var(--bg-surface)" strokeWidth="2" />
                </>
              )}
            </>
          )}
        </svg>
      )}
      <p
        aria-live="polite"
        className={`pointer-events-none absolute top-0 -translate-x-1/2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs whitespace-nowrap ${shown === null ? "sr-only" : ""}`}
        style={shown === null ? undefined : { left: Math.min(Math.max(x(shown), 90), width - 90) }}
      >
        {shown !== null && (
          <>
            <span className="text-[var(--text-muted)]">{points[shown].label}</span>{" "}
            {points[shown].missing ? (
              <span className="text-[var(--text-secondary)]">No data yet</span>
            ) : (
              <>
                <strong className="tabular-nums text-[var(--text-primary)]">{formatNumber(points[shown].value)}</strong>{" "}
                <span className="text-[var(--text-secondary)]">{unit}</span>
              </>
            )}
          </>
        )}
      </p>
    </div>
  );
}

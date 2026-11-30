import { useEffect, useRef, useState } from "react";
import { niceScale, type Stack } from "./model";

const H = 220;
const PAD = { top: 10, right: 8, bottom: 26, left: 56 };

/**
 * Daily stacked bars with a legend, hover tooltip and recessive axes. Colors
 * come from --series-N tokens in fixed order; "Other" is always neutral.
 */
export function StackedBars(props: {
  stack: Stack;
  label: (series: string) => string;
  format: (n: number) => string;
  formatAxis: (n: number) => string;
  title: string;
}) {
  const { stack, label, format, formatAxis } = props;
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(280, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const color = (i: number) => (stack.series[i] === "Other" ? "var(--series-other)" : `var(--series-${i + 1})`);
  const n = stack.days.length;
  const plotW = width - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const { max, step } = niceScale(Math.max(0, ...stack.totals));
  const slot = plotW / Math.max(1, n);
  const barW = Math.max(2, Math.min(28, slot - Math.max(2, slot * 0.25)));
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const ticks: number[] = [];
  for (let t = 0; t <= max + step / 2; t += step) ticks.push(t);
  const labelEvery = Math.max(1, Math.ceil(n / Math.floor(plotW / 64)));

  const tipDay = hover === null ? null : hover;
  const tipLeft = tipDay === null ? 0 : PAD.left + slot * tipDay + slot / 2;

  return (
    <div className="viz" ref={host}>
      {stack.series.length > 1 && (
        <ul className="viz-legend" aria-label="Legend">
          {stack.series.map((s, i) => (
            <li key={s}>
              <span className="viz-swatch" style={{ background: color(i) }} aria-hidden="true" />
              {label(s)}
            </li>
          ))}
        </ul>
      )}
      <div className="viz-plot">
        <svg width={width} height={H} role="img" aria-label={props.title} onMouseLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="viz-grid" x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} />
              <text className="viz-tick" x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end">
                {formatAxis(t)}
              </text>
            </g>
          ))}
          {stack.days.map((d, di) => {
            const x = PAD.left + slot * di + (slot - barW) / 2;
            let acc = 0;
            const top = stack.values[di].reduce((last, v, si) => (v > 0 ? si : last), -1);
            return (
              <g key={d} opacity={hover === null || hover === di ? 1 : 0.55}>
                {stack.values[di].map((v, si) => {
                  if (v <= 0) return null;
                  const y0 = y(acc);
                  acc += v;
                  const y1 = y(acc);
                  const h = Math.max(1, y0 - y1);
                  const r = si === top ? Math.min(4, barW / 2, h) : 0;
                  // Rounded top on the last segment only; a 2px surface gap separates segments.
                  const path =
                    `M${x},${y0} V${y1 + r} ` +
                    (r ? `Q${x},${y1} ${x + r},${y1} H${x + barW - r} Q${x + barW},${y1} ${x + barW},${y1 + r} ` : `H${x + barW} `) +
                    `V${y0} Z`;
                  return <path key={si} d={path} fill={color(si)} className="viz-seg" />;
                })}
                {di % labelEvery === 0 && (
                  <text className="viz-tick" x={x + barW / 2} y={H - 8} textAnchor="middle">
                    {shortDay(d)}
                  </text>
                )}
                <rect
                  x={PAD.left + slot * di}
                  y={PAD.top}
                  width={slot}
                  height={plotH}
                  fill="transparent"
                  onMouseEnter={() => setHover(di)}
                />
              </g>
            );
          })}
          <line className="viz-axis" x1={PAD.left} x2={width - PAD.right} y1={y(0)} y2={y(0)} />
        </svg>
        {tipDay !== null && (
          <div
            className="viz-tip"
            role="status"
            style={{ left: Math.min(Math.max(tipLeft, 90), width - 90), top: 4 }}
          >
            <div className="viz-tip-head">
              {longDay(stack.days[tipDay])} · <strong>{format(stack.totals[tipDay])}</strong>
            </div>
            {stack.series.map((s, si) =>
              stack.values[tipDay][si] > 0 ? (
                <div key={s} className="viz-tip-row">
                  <span className="viz-swatch" style={{ background: color(si) }} aria-hidden="true" />
                  <span className="grow">{label(s)}</span>
                  <span>{format(stack.values[tipDay][si])}</span>
                </div>
              ) : null,
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function shortDay(iso: string): string {
  return new Date(iso + "T00:00:00Z").toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

function longDay(iso: string): string {
  return new Date(iso + "T00:00:00Z").toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

// An app's chart (`chart` in packages/shared/src/plugins/ui.ts), drawn in the
// dashboard's own chart language (components/admin/analytics/SalesTrendChart):
// 2px lines over a light wash, the five chart colours in order, three clean
// ticks on one axis, a crosshair and one readout that follow the pointer or
// the arrow keys (one tab stop: arrows, Home and End), a legend whenever
// colour tells series apart, and the numbers as a table for screen readers.
// On a right-to-left page the plot mirrors: its first point sits at the right.
// Loaded only when a tree holds a chart (PluginUiRenderer).
import { useId, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { cn } from "@scalius/shared/utils";
import type { PluginUiNode } from "@scalius/shared/plugins/ui";
import { formatNumber, useMessages } from "~/i18n";
import { appUiMessages } from "~/i18n/app-ui";

type Chart = Extract<PluginUiNode, { type: "chart" }>;

const WIDTH = 720;
const HEIGHT = 200;
const TOP = 8;
// Literal class names, one per series, so the stylesheet holds each.
const STROKE = ["stroke-chart-1", "stroke-chart-2", "stroke-chart-3", "stroke-chart-4", "stroke-chart-5"] as const;
const FILL = ["fill-chart-1", "fill-chart-2", "fill-chart-3", "fill-chart-4", "fill-chart-5"] as const;
const SWATCH = ["bg-chart-1", "bg-chart-2", "bg-chart-3", "bg-chart-4", "bg-chart-5"] as const;
const TEXT = ["text-chart-1", "text-chart-2", "text-chart-3", "text-chart-4", "text-chart-5"] as const;

/**
 * One value scale for the whole axis: a clean step (1, 2, 2.5 or 5 × 10ⁿ)
 * that spans every value and zero in at most four steps, its ends on whole
 * steps, and a tick at every step. Each tick is drawn at its value, so a
 * label always sits on its gridline, negatives included.
 */
export function chartScale(values: readonly number[]): { low: number; high: number; ticks: number[] } {
  const highest = Math.max(0, ...values);
  const lowest = Math.min(0, ...values);
  if (highest === lowest) return { low: 0, high: 1, ticks: [1, 0.5, 0] };
  const rough = (highest - lowest) / 4;
  const base = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((multiple) => multiple * base).find((candidate) => candidate >= rough * (1 - 1e-9))!;
  // Whole steps, read back without binary noise (0.1 × 3 is 0.3).
  const at = (index: number) => Number((index * step).toPrecision(12));
  const from = Math.floor(lowest / step + 1e-9);
  const to = Math.ceil(highest / step - 1e-9);
  const ticks: number[] = [];
  for (let index = to; index >= from; index -= 1) ticks.push(at(index));
  return { low: at(from), high: at(to), ticks };
}

/** Whether the element lays out right to left (the plot then runs from the right edge). */
const rtl = (element: Element) => getComputedStyle(element).direction === "rtl";

export function AppChart({ node, format }: { node: Chart; format: (value: number) => string }) {
  const t = useMessages(appUiMessages);
  const titleId = useId();
  const [active, setActive] = useState<number | null>(null);
  const count = node.labels.length;
  const last = count - 1;
  const onKeyDown = (event: KeyboardEvent<Element>) => {
    const from = active ?? last;
    // The plot mirrors on a right-to-left page, so the arrow toward its start steps back.
    const back = rtl(event.currentTarget) ? "ArrowRight" : "ArrowLeft";
    const next = { [back]: from - 1, [back === "ArrowLeft" ? "ArrowRight" : "ArrowLeft"]: from + 1, ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setActive(Math.min(last, Math.max(0, next)));
  };
  const keyboard = {
    tabIndex: 0,
    role: "img",
    "aria-label": `${node.title}. ${t("chartKeys")}`,
    onKeyDown,
    onFocus: () => setActive((value) => value ?? last),
    onBlur: () => setActive(null),
  } as const;
  const shown = active === null ? null : active;
  const readout = shown === null ? null : (
    <div className="space-y-0.5">
      <p className="text-muted-foreground">{node.labels[shown]}</p>
      {node.series.map((series, index) => (
        <p key={index} className="flex items-center gap-2">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", SWATCH[node.kind === "donut" ? shown : index])} />
          <span className="font-semibold tabular-nums">{series.values[shown] === null ? "—" : format(series.values[shown]!)}</span>
          {node.kind === "donut" ? null : <span className="min-w-0 truncate text-muted-foreground">{series.name}</span>}
        </p>
      ))}
    </div>
  );

  return (
    <figure aria-labelledby={titleId} className="min-w-0 space-y-3">
      <figcaption className="space-y-1">
        <p id={titleId} className="text-body font-medium">{node.title}</p>
        {node.description ? <p className="whitespace-pre-wrap break-words text-body text-muted-foreground">{node.description}</p> : null}
      </figcaption>
      {node.kind === "donut"
        ? <Donut node={node} format={format} active={active} setActive={setActive} keyboard={keyboard} readout={readout} />
        : <Cartesian node={node} format={format} active={active} setActive={setActive} keyboard={keyboard} readout={readout} />}
      {/* The numbers themselves, for screen readers (the drawing is one image). */}
      <table className="sr-only">
        <caption>{node.title}</caption>
        <thead>
          <tr>
            <th scope="col">{t("chartPoint")}</th>
            {node.series.map((series, index) => <th key={index} scope="col">{series.name}</th>)}
          </tr>
        </thead>
        <tbody>
          {node.labels.map((label, row) => (
            <tr key={row}>
              <th scope="row">{label}</th>
              {node.series.map((series, index) => <td key={index}>{series.values[row] === null ? "—" : format(series.values[row]!)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

interface PartProps {
  node: Chart;
  format: (value: number) => string;
  active: number | null;
  setActive: (index: number | null) => void;
  keyboard: Record<string, unknown>;
  readout: ReactNode;
}

function Legend({ items }: { items: Array<{ name: string; value?: string }> }) {
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-body text-muted-foreground" aria-hidden>
      {items.map((item, index) => (
        <li key={index} className="flex min-w-0 items-center gap-2">
          <span className={cn("size-2 shrink-0 rounded-full", SWATCH[index])} />
          <span className="min-w-0 break-words">{item.name}</span>
          {item.value ? <span className="tabular-nums text-foreground">{item.value}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** Lines, areas or grouped bars over the labels, with one value axis. */
function Cartesian({ node, format, active, setActive, keyboard, readout }: PartProps) {
  const washId = useId();
  const count = node.labels.length;
  const last = count - 1;
  const values = node.series.flatMap((series) => series.values.filter((value): value is number => value !== null));
  const { low, high, ticks } = chartScale(values);
  const span = high - low || 1;
  const bars = node.kind === "bar";
  const slot = WIDTH / count;
  const x = (index: number) => (bars ? slot * (index + 0.5) : count <= 1 ? WIDTH / 2 : (index / last) * WIDTH);
  const y = (value: number) => HEIGHT - ((value - low) / span) * (HEIGHT - TOP);
  const path = (series: Array<number | null>) => series.reduce<{ d: string; open: boolean }>((acc, value, index) => {
    if (value === null) return { ...acc, open: false };
    return { d: `${acc.d}${acc.open ? "L" : "M"}${x(index).toFixed(1)},${y(value).toFixed(1)}`, open: true };
  }, { d: "", open: false }).d;
  const flip = active !== null && active > last / 2;
  const crosshair = active === null ? 0 : (x(active) / WIDTH) * 100;
  // The pointer's nearest point: as it moves, and where a finger taps (a phone has no hover).
  const onPointer = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (rtl(event.currentTarget) ? rect.right - event.clientX : event.clientX - rect.left) / rect.width;
    setActive(Math.min(last, Math.max(0, bars ? Math.floor(ratio * count) : Math.round(ratio * last))));
  };
  const groupWidth = slot * 0.7;
  const barWidth = groupWidth / node.series.length;

  return (
    <div className="space-y-3">
      {node.series.length > 1 ? <Legend items={node.series.map((series) => ({ name: series.name }))} /> : null}
      <div className="flex gap-2">
        {/* The value axis: each label at its own value, level with its gridline; the hidden copies give the column its width. */}
        <div className="relative h-48 shrink-0 text-end text-caption text-muted-foreground tabular-nums" aria-hidden>
          {ticks.map((tick, index) => <span key={`w${index}`} className="invisible block h-0">{format(tick)}</span>)}
          {ticks.map((tick, index) => (
            <span
              key={index}
              className="absolute end-0 top-(--tick-y) -translate-y-1/2 whitespace-nowrap"
              style={{ "--tick-y": `${(y(tick) / HEIGHT) * 100}%` } as CSSProperties}
            >
              {format(tick)}
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="relative h-48" onPointerMove={onPointer} onPointerDown={onPointer} onPointerLeave={() => setActive(null)}>
            <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" className="size-full overflow-visible rounded-sm rtl:-scale-x-100" {...keyboard}>
              <defs>
                {node.series.map((_, index) => (
                  <linearGradient key={index} id={`${washId}-${index}`} x1="0" x2="0" y1="0" y2="1" className={TEXT[index]}>
                    <stop offset="0" stopColor="currentColor" stopOpacity={0.12} />
                    <stop offset="1" stopColor="currentColor" stopOpacity={0.02} />
                  </linearGradient>
                ))}
              </defs>
              {ticks.map((tick, index) => (
                <line key={index} x1={0} x2={WIDTH} y1={y(tick)} y2={y(tick)} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
              ))}
              {bars ? node.series.map((series, index) => series.values.map((value, point) => (value === null ? null : (
                <rect
                  key={`${index}-${point}`}
                  x={x(point) - groupWidth / 2 + index * barWidth}
                  width={Math.max(1, barWidth - 2)}
                  y={Math.min(y(value), y(0))}
                  height={Math.max(1, Math.abs(y(value) - y(0)))}
                  className={cn(FILL[index], active !== null && active !== point && "opacity-50")}
                />
              )))) : node.series.map((series, index) => {
                const d = path(series.values);
                const whole = series.values.every((value) => value !== null);
                return (
                  <g key={index}>
                    {node.kind === "area" && whole && count > 1 ? <path d={`${d}L${WIDTH},${y(Math.max(low, 0))}L0,${y(Math.max(low, 0))}Z`} fill={`url(#${washId}-${index})`} /> : null}
                    <path d={d} fill="none" className={STROKE[index]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                  </g>
                );
              })}
              {active !== null && !bars ? (
                <line x1={x(active)} x2={x(active)} y1={0} y2={HEIGHT} className="stroke-muted-foreground" strokeWidth={1} vectorEffect="non-scaling-stroke" />
              ) : null}
            </svg>
            {/* Dots in HTML so they stay round on a stretched chart: one per series at the point read. */}
            {active !== null && !bars ? node.series.map((series, index) => (series.values[active] === null ? null : (
              <span
                key={index}
                aria-hidden
                className={cn("pointer-events-none absolute inset-s-(--dot-x) top-(--dot-y) size-3 -translate-x-1/2 -translate-y-1/2 rtl:translate-x-1/2 rounded-full border-2 border-card", SWATCH[index])}
                style={{ "--dot-x": `${crosshair}%`, "--dot-y": `${(y(series.values[active]!) / HEIGHT) * 100}%` } as CSSProperties}
              />
            ))) : null}
            {readout ? (
              <div
                role="status"
                aria-live="polite"
                className={cn("pointer-events-none absolute top-0 z-10 min-w-40 max-w-64 rounded-lg bg-popover px-3 py-2 text-body shadow-popover", flip ? "inset-e-(--tip-edge)" : "inset-s-(--tip-edge)")}
                style={{ "--tip-edge": `${flip ? 100 - crosshair + 2 : crosshair + 2}%` } as CSSProperties}
              >
                {readout}
              </div>
            ) : null}
          </div>
          <div className="flex justify-between gap-2 text-caption text-muted-foreground" aria-hidden>
            <span className="min-w-0 truncate">{node.labels[0]}</span>
            {count > 2 ? <span className="min-w-0 truncate">{node.labels[Math.floor(last / 2)]}</span> : null}
            <span className="min-w-0 truncate">{count > 1 ? node.labels[last] : null}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

const RADIUS = 40;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** One series' shares as a ring, its total in the middle, each slice in the legend with its value and share. */
function Donut({ node, format, active, setActive, keyboard, readout }: PartProps) {
  const values = node.series[0]!.values.map((value) => value ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  let offset = 0;
  const slices = values.map((value) => {
    const length = total > 0 ? (value / total) * CIRCUMFERENCE : 0;
    const slice = { length, offset };
    offset += length;
    return slice;
  });
  const percent = (value: number) => formatNumber(total > 0 ? value / total : 0, { style: "percent", maximumFractionDigits: 1 });
  return (
    <div className="flex flex-wrap items-center gap-6">
      <div className="relative size-40 shrink-0" onPointerLeave={() => setActive(null)}>
        <svg viewBox="0 0 100 100" className="size-full -rotate-90 rounded-full" {...keyboard}>
          <circle cx={50} cy={50} r={RADIUS} fill="none" className="stroke-muted" strokeWidth={14} />
          {slices.map((slice, index) => (slice.length === 0 ? null : (
            <circle
              key={index}
              cx={50}
              cy={50}
              r={RADIUS}
              fill="none"
              className={cn(STROKE[index], active !== null && active !== index && "opacity-50")}
              strokeWidth={14}
              strokeDasharray={`${slice.length} ${CIRCUMFERENCE - slice.length}`}
              strokeDashoffset={-slice.offset}
              onPointerEnter={() => setActive(index)}
              onPointerDown={() => setActive(index)}
            />
          )))}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center" aria-hidden>
          <span className="max-w-full truncate text-body font-semibold tabular-nums">{format(active === null ? total : values[active]!)}</span>
          <span className="max-w-full truncate text-caption text-muted-foreground">{active === null ? node.series[0]!.name : node.labels[active]}</span>
        </div>
      </div>
      {/* Beside the ring where there is room, under it on a phone: never squeezed to a letter a line. */}
      <div className="min-w-48 flex-1 space-y-2">
        <Legend items={node.labels.map((label, index) => ({ name: label, value: `${format(values[index]!)} · ${percent(values[index]!)}` }))} />
        {readout ? <div role="status" aria-live="polite" className="sr-only">{readout}</div> : null}
      </div>
    </div>
  );
}

/**
 * The small drawings beside a choice. Four signs, the same everywhere: a
 * photo, a line of words, a button and a dot; only their places change, so
 * two choices are told apart at a glance and never by reading.
 */
import type { ReactNode } from "react";

type Box = [x: number, y: number, width: number, height: number];
const Photo = ({ at, r = 2 }: { at: Box; r?: number }) => <rect x={at[0]} y={at[1]} width={at[2]} height={at[3]} rx={r} className="fill-info-surface stroke-info" strokeWidth="1" />;
const Line = ({ at }: { at: [x: number, y: number, width: number] }) => <rect x={at[0]} y={at[1]} width={at[2]} height="2.5" rx="1.25" className="fill-muted-foreground" opacity="0.55" />;
const Press = ({ at, quiet = false, r = 2 }: { at: Box; quiet?: boolean; r?: number }) => <rect x={at[0]} y={at[1]} width={at[2]} height={at[3]} rx={r} className={quiet ? "fill-none stroke-foreground" : "fill-foreground stroke-foreground"} strokeWidth="1" />;
const Dot = ({ at, r = 2.5, on = false }: { at: [x: number, y: number]; r?: number; on?: boolean }) => <circle cx={at[0]} cy={at[1]} r={r} className={on ? "fill-info stroke-foreground" : "fill-info"} strokeWidth="1" />;
const Lines = ({ x, y, widths, gap = 6 }: { x: number; y: number; widths: number[]; gap?: number }) => <>{widths.map((width, at) => <Line key={at} at={[x, y + at * gap, width]} />)}</>;

const words = <><Line at={[55, 12, 22]} /><Line at={[55, 18, 14]} /><Press at={[55, 26, 22, 6]} /></>;
const beside = (part: ReactNode) => <>{part}{words}</>;
/** Setting -> choice -> drawing, on 84 x 64. */
export const PRODUCT_DRAWINGS = {
  photos: {
    left: beside(<><Photo at={[14, 8, 35, 40]} /><Photo at={[6, 8, 6, 8]} r={1} /><Photo at={[6, 18, 6, 8]} r={1} /><Photo at={[6, 28, 6, 8]} r={1} /></>),
    right: beside(<><Photo at={[6, 8, 35, 40]} /><Photo at={[43, 8, 6, 8]} r={1} /><Photo at={[43, 18, 6, 8]} r={1} /><Photo at={[43, 28, 6, 8]} r={1} /></>),
    below: beside(<><Photo at={[6, 8, 43, 36]} /><Photo at={[6, 47, 8, 8]} r={1} /><Photo at={[16, 47, 8, 8]} r={1} /><Photo at={[26, 47, 8, 8]} r={1} /></>),
    grid: beside(<><Photo at={[6, 8, 20.5, 23]} /><Photo at={[28.5, 8, 20.5, 23]} /><Photo at={[6, 33, 20.5, 23]} /><Photo at={[28.5, 33, 20.5, 23]} /></>),
    stack: beside(<><Photo at={[6, 8, 43, 28]} /><Photo at={[6, 38, 43, 18]} /></>),
    slider: beside(<><Photo at={[6, 8, 34, 44]} /><path d="M49 8h-5a2 2 0 0 0-2 2v40a2 2 0 0 0 2 2h5" className="fill-info-surface stroke-info" strokeWidth="1" /></>),
  },
  width: {
    half: <><Photo at={[8, 10, 32, 42]} /><Lines x={46} y={14} widths={[28, 18]} /><Press at={[46, 28, 28, 6]} /></>,
    large: <><Photo at={[8, 10, 44, 42]} /><Lines x={57} y={14} widths={[19, 12]} /><Press at={[57, 28, 19, 6]} /></>,
    edge: <><rect x="0" y="0" width="54" height="64" className="fill-info-surface" /><path d="M54 0v64" className="stroke-info" /><Lines x={60} y={14} widths={[18, 12]} /><Press at={[60, 28, 18, 6]} /></>,
  },
  optionWords: {
    soft: <>{[0, 1, 2].map((at) => <Press key={at} at={[12 + at * 21, 25, 17, 14]} quiet={at !== 0} r={3} />)}</>,
    joined: <>{[0, 1, 2].map((at) => <Press key={at} at={[13 + at * 19, 25, 19, 14]} quiet={at !== 0} r={0} />)}</>,
    pills: <>{[0, 1, 2].map((at) => <Press key={at} at={[12 + at * 21, 25, 17, 14]} quiet={at !== 0} r={7} />)}</>,
    list: <><Press at={[12, 25, 60, 14]} quiet r={3} /><Line at={[18, 30.75, 22]} /><path d="m62 30 3 3 3-3" className="fill-none stroke-foreground" /></>,
  },
  optionColours: {
    dots: <>{[0, 1, 2].map((at) => <Dot key={at} at={[22 + at * 20, 32]} r={7} on={at === 0} />)}</>,
    photos: <>{[0, 1, 2].map((at) => <Photo key={at} at={[11 + at * 22, 22, 18, 20]} />)}</>,
    named: <>{[0, 1, 2].map((at) => <g key={at}><Press at={[10 + at * 22, 17, 19, 30]} quiet r={3} /><Photo at={[12.5 + at * 22, 19.5, 14, 16]} r={1.5} /><Line at={[13.5 + at * 22, 40, 12]} /></g>)}</>,
    words: <>{[0, 1].map((at) => <g key={at}><Press at={[12 + at * 31, 25, 28, 14]} quiet r={3} /><Dot at={[19 + at * 31, 32]} r={0} /><Line at={[18 + at * 31, 30.75, 16]} /></g>)}</>,
    list: <><Press at={[12, 25, 60, 14]} quiet r={3} /><Line at={[18, 30.75, 28]} /><path d="m62 30 3 3 3-3" className="fill-none stroke-foreground" /></>,
  },
  details: {
    open: <><Line at={[10, 10, 22]} /><Lines x={10} y={18} widths={[64, 60, 64, 40]} gap={5} /><Line at={[10, 42, 18]} /><Lines x={10} y={50} widths={[64, 52]} gap={5} /></>,
    folds: <><Line at={[10, 10, 22]} /><path d="M70 11.25h6" className="stroke-foreground" /><Lines x={10} y={18} widths={[56, 60, 40]} gap={5} /><path d="M10 36h66M10 47h66M10 58h66" className="stroke-border" /><Line at={[10, 40, 26]} /><path d="M70 41.5h6m-3-3v6M70 52.5h6m-3-3v6" className="stroke-foreground" /><Line at={[10, 51, 20]} /></>,
    tabs: <><Line at={[10, 12, 16]} /><path d="M10 19h16" className="stroke-foreground" strokeWidth="2" /><Line at={[33, 12, 16]} /><Line at={[56, 12, 16]} /><path d="M10 19.5h66" className="stroke-border" /><Lines x={10} y={27} widths={[64, 58, 64, 36]} /></>,
    more: <><Line at={[10, 10, 22]} /><Lines x={10} y={19} widths={[64, 60, 62]} /><path d="M10 45h22" className="stroke-foreground" strokeWidth="2" /></>,
  },
  detailsAt: {
    beside: <><Photo at={[8, 10, 34, 40]} /><Lines x={48} y={12} widths={[28, 18]} /><Press at={[48, 25, 28, 6]} /><Lines x={48} y={37} widths={[28, 26, 28, 16]} gap={4.5} /></>,
    below: <><Photo at={[8, 8, 34, 26]} /><Lines x={48} y={11} widths={[28, 18]} /><Press at={[48, 24, 28, 6]} /><Lines x={8} y={41} widths={[68, 62, 68, 40]} gap={4.5} /></>,
  },
  facts: {
    none: <><Lines x={14} y={18} widths={[44, 26]} /><Press at={[14, 36, 56, 9]} /></>,
    line: <><Lines x={14} y={14} widths={[44, 26]} /><path d="M14 31h48" className="stroke-info" strokeWidth="2" strokeDasharray="12 3" /><Press at={[14, 39, 56, 9]} /></>,
    table: <>{[0, 1, 2].map((at) => <g key={at}><rect x="12" y={13 + at * 13} width="60" height="11" rx="2" className={at % 2 ? "fill-none" : "fill-secondary"} /><Line at={[16, 17.25 + at * 13, 16]} /><Line at={[42, 17.25 + at * 13, 22]} /></g>)}</>,
    signs: <><path d="M10 18h64M10 46h64M32 18v28M53 18v28" className="stroke-border" />{[0, 1, 2].map((at) => <g key={at}><rect x={13 + at * 21} y="25" width="14" height="5" rx="2" className="fill-foreground" /><Line at={[13 + at * 21, 35, 11]} /></g>)}</>,
  },
  buttons: {
    one: <Press at={[12, 27, 60, 11]} r={3} />,
    stacked: <><Press at={[12, 19, 60, 11]} r={3} /><Press at={[12, 34, 60, 11]} quiet r={3} /></>,
    side: <><Press at={[12, 27, 28, 11]} quiet r={3} /><Press at={[44, 27, 28, 11]} r={3} /></>,
  },
} as const satisfies Record<string, Record<string, ReactNode>>;
export type ProductDrawing = keyof typeof PRODUCT_DRAWINGS;

export function ChoiceDrawing({ children }: { children: ReactNode }) {
  return <svg viewBox="0 0 84 64" className="block w-full rounded-md bg-card" aria-hidden="true">{children}</svg>;
}

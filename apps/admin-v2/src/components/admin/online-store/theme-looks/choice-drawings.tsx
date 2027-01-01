/**
 * The small drawings of the choices, 84 x 64. A few signs, the same
 * everywhere: a photo, a line of words, a button, a dot, the edge of
 * something. Only their places change, so two choices are told apart at a
 * glance. Colours, letters, buttons and corners are samples instead
 * (ChoiceSamples.tsx).
 */
import type { ReactNode } from "react";
import type { DesignChoice, DesignSettingId } from "./design-settings";

type Box = [x: number, y: number, width: number, height: number];
const PHOTO = "fill-info-surface stroke-info";
const EDGE = "fill-none stroke-input";
const [PAPER, INK] = ["fill-white", "fill-black"];
const Photo = ({ at, r = 2 }: { at: Box; r?: number }) => <rect x={at[0]} y={at[1]} width={at[2]} height={at[3]} rx={r} className={PHOTO} />;
const Fill = ({ at, r = 0, tone = "fill-secondary" }: { at: Box; r?: number; tone?: string }) => <rect x={at[0]} y={at[1]} width={at[2]} height={at[3]} rx={r} className={tone} />;
const Edge = ({ at, r = 2 }: { at: Box; r?: number }) => <rect x={at[0]} y={at[1]} width={at[2]} height={at[3]} rx={r} className={EDGE} />;
const Line = ({ at, h = 2.5, tone = "fill-muted-foreground opacity-60" }: { at: [x: number, y: number, width: number]; h?: number; tone?: string }) => <rect x={at[0]} y={at[1]} width={at[2]} height={h} rx={Math.min(h / 2, 1.5)} className={tone} />;
const Title = ({ at, h = 4 }: { at: [x: number, y: number, width: number]; h?: number }) => <Line at={at} h={h} tone="fill-foreground" />;
const Press = ({ at, quiet = false, r = 2 }: { at: Box; quiet?: boolean; r?: number }) => <rect x={at[0]} y={at[1]} width={at[2]} height={at[3]} rx={r} className={quiet ? "fill-none stroke-foreground" : "fill-foreground stroke-foreground"} />;
const Dot = ({ at, r = 2.5, on = false }: { at: [x: number, y: number]; r?: number; on?: boolean }) => <circle cx={at[0]} cy={at[1]} r={r} className={on ? "fill-info stroke-foreground" : "fill-info"} />;
const Lines = ({ x, y, widths, gap = 6 }: { x: number; y: number; widths: readonly number[]; gap?: number }) => <>{widths.map((width, at) => <Line key={at} at={[x, y + at * gap, width]} />)}</>;
const Path = ({ d, tone = "stroke-foreground", width = 1 }: { d: string; tone?: string; width?: number }) => <path d={d} className={`fill-none ${tone}`} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />;
const each = (count: number, draw: (at: number) => ReactNode) => Array.from({ length: count }, (_, at) => <g key={at}>{draw(at)}</g>);

/** A product as every small picture shows it: photo, name, price. */
const Thing = ({ x, y, w, h, words = true }: { x: number; y: number; w: number; h: number; words?: boolean }) => <><Photo at={[x, y, w, h]} />{words && <><Line at={[x, y + h + 3, w * 0.8]} h={2} /><Title at={[x, y + h + 7, w * 0.45]} h={2} /></>}</>;
const buying = <><Lines x={55} y={12} widths={[22, 14]} /><Press at={[55, 26, 22, 6]} /></>;
const list = (words?: number) => <><Press at={[12, 25, 60, 14]} quiet r={3} /><Line at={[18, 30.75, words ?? 26]} /><Path d="m62 30.5 3 3 3-3" /></>;
/** A phone's screen. */
const phone = (inside: ReactNode) => <><rect x="25" y="3" width="34" height="58" rx="5" className={EDGE} />{inside}</>;
/** The top of a page: `rows` high, with the page's photo under it. */
const top = (inside: ReactNode, height = 14) => <><Photo at={[6, height + 8, 72, 50 - height]} /><Path d={`M4 ${height + 4}h76`} tone="stroke-input" />{inside}</>;
const menuWords = (x: number, y: number, count = 3) => each(count, (at) => <Line at={[x + at * 11, y, 8]} h={2} />);
const icons = (y: number, count = 2) => each(count, (at) => <circle cx={74 - at * 7} cy={y} r="2" className="fill-none stroke-foreground" />);
const two = (draw: (x: number) => ReactNode) => <>{draw(9)}{draw(46)}</>;
const grid = (across: number, gap: number, rows = 2, rest = 6) => {
  const width = (84 - rest * 2 - gap * (across - 1)) / across;
  const height = (52 - gap * (rows - 1)) / rows;
  return <>{each(across * rows, (at) => <Photo at={[rest + (at % across) * (width + gap), 6 + Math.floor(at / across) * (height + gap), width, height]} r={gap < 2 ? 0 : 1.5} />)}</>;
};

const below = <>{each(3, (at) => <Photo at={[7 + at * 24.5, 34, 21, 24]} />)}</>;
const lastRow = <>{each(3, (at) => <Photo at={[7 + at * 24.5, 6, 21, 26]} />)}</>;

type Drawings = { [Id in Exclude<DesignSettingId, "letters" | "buttonShape" | "corners" | "cartSign" | "iconLine">]: { [Value in `${DesignChoice<Id>}`]: ReactNode } };

export const CHOICE_DRAWINGS: Drawings = {
  titles: {
    small: <><Title at={[10, 14, 22]} h={3.5} /><Lines x={10} y={24} widths={[60, 54, 60, 34]} /></>,
    medium: <><Title at={[10, 12, 36]} h={7} /><Lines x={10} y={27} widths={[60, 54, 60, 34]} /></>,
    large: <><Title at={[10, 9, 56]} h={13} /><Lines x={10} y={30} widths={[60, 54, 60, 34]} /></>,
  },
  titleSide: {
    start: <><Title at={[9, 9, 30]} h={5} />{each(3, (at) => <Photo at={[9 + at * 23, 22, 20, 30]} />)}</>,
    middle: <><Title at={[27, 9, 30]} h={5} />{each(3, (at) => <Photo at={[9 + at * 23, 22, 20, 30]} />)}</>,
  },
  capitals: {
    false: <><Path d="m26 43 8-22 8 22M29 36h10" width={3} /><circle cx="52" cy="37" r="5.5" className="fill-none stroke-foreground" strokeWidth="3" /><Path d="M58 31v12" width={3} /></>,
    true: <><Path d="m22 43 8-22 8 22M25 36h10" width={3} /><Path d="m45 43 8-22 8 22M48 36h10" width={3} /></>,
  },
  room: {
    close: <>{each(3, (at) => <Photo at={[12, 5 + at * 18.5, 60, 16.5]} />)}</>,
    medium: <>{each(3, (at) => <Photo at={[12, 4 + at * 20.5, 60, 14]} />)}</>,
    airy: <>{each(2, (at) => <Photo at={[12, 8 + at * 32, 60, 16]} />)}</>,
  },
  buttonEffect: {
    shade: <><Press at={[12, 14, 60, 13]} r={3} /><Fill at={[12, 37, 60, 13]} r={3} tone="fill-muted-foreground" /><Pointer x={50} y={42} /></>,
    swap: <><Press at={[12, 14, 60, 13]} r={3} /><Press at={[12, 37, 60, 13]} quiet r={3} /><Pointer x={50} y={42} /></>,
    slide: <><Press at={[12, 14, 60, 13]} r={3} /><Press at={[12, 37, 60, 13]} r={3} /><Fill at={[12, 37, 34, 13]} r={3} tone="fill-info" /><Pointer x={42} y={42} /></>,
  },
  secondButton: {
    line: <><Press at={[12, 15, 60, 13]} r={3} /><Press at={[12, 35, 60, 13]} quiet r={3} /></>,
    soft: <><Press at={[12, 15, 60, 13]} r={3} /><Fill at={[12, 35, 60, 13]} r={3} tone="fill-secondary" /></>,
  },

  header: {
    "inline-nav": top(<><Press at={[6, 7, 12, 5]} />{menuWords(23, 8.5)}{icons(9.5)}</>),
    "search-first": top(<><Press at={[6, 6, 12, 5]} /><Edge at={[22, 4, 40, 9]} r={3} />{icons(8.5)}{menuWords(6, 18.5, 5)}</>, 20),
    "centered-logo": top(<>{menuWords(6, 8.5, 2)}<Press at={[34, 7, 16, 5]} />{icons(9.5)}</>),
    "two-rows": top(<><Press at={[33, 5, 18, 6]} />{icons(8.5)}{menuWords(26, 18)}</>, 20),
  },
  headerTone: {
    light: top(<><Press at={[6, 7, 12, 5]} />{menuWords(23, 8.5)}{icons(9.5)}</>),
    dark: <><Photo at={[6, 22, 72, 36]} /><Fill at={[0, 0, 84, 18]} tone="fill-foreground" /><Fill at={[6, 7, 12, 5]} r={2} tone="fill-card" />{each(3, (at) => <Fill at={[23 + at * 11, 8.5, 8, 2]} r={1} tone="fill-card" />)}</>,
    brand: <><Photo at={[6, 22, 72, 36]} /><Fill at={[0, 0, 84, 18]} tone="fill-info" /><Press at={[6, 7, 12, 5]} />{each(3, (at) => <Fill at={[23 + at * 11, 8.5, 8, 2]} r={1} tone="fill-foreground" />)}</>,
  },
  headerOver: {
    false: top(<><Press at={[6, 7, 12, 5]} />{menuWords(23, 8.5)}</>),
    true: <><rect x="0" y="0" width="84" height="54" className={PHOTO} /><Press at={[6, 7, 12, 5]} />{menuWords(23, 8.5)}</>,
  },
  menu: {
    list: <>{menuWords(6, 8.5, 4)}<Path d="M4 16h76" tone="stroke-input" /><Edge at={[16, 18, 26, 38]} /><Lines x={20} y={24} widths={[16, 12, 18, 13]} gap={7} /></>,
    panel: <>{menuWords(6, 8.5, 4)}<Path d="M4 16h76" tone="stroke-input" /><Edge at={[4, 18, 76, 38]} />{each(2, (at) => <Lines x={9 + at * 17} y={24} widths={[12, 9, 12, 8]} gap={7} />)}<Photo at={[44, 22, 15, 30]} /><Photo at={[61, 22, 15, 30]} /></>,
    side: <><Path d="M66 7h12M66 11h12" /><Photo at={[42, 18, 36, 38]} /><rect x="0.5" y="0.5" width="34" height="63" className="fill-card stroke-input" /><Lines x={6} y={10} widths={[20, 14, 22, 16, 19]} gap={10} /></>,
  },
  phoneMenu: {
    words: phone(<Lines x={30} y={12} widths={[18, 14, 20, 12, 17, 15]} gap={8} />),
    large: phone(each(4, (at) => <Title at={[30, 11 + at * 12, [22, 16, 24, 14][at]!]} h={6} />)),
    pictures: phone(each(4, (at) => <><Photo at={[29.5, 9 + at * 12.5, 9, 9]} /><Line at={[42, 12 + at * 12.5, 13]} /></>)),
  },
  phoneBar: {
    menu: phone(<><Path d="M29 9h5M29 12h5" /><Photo at={[29, 17, 12, 15]} /><Photo at={[43, 17, 12, 15]} /><Photo at={[29, 35, 12, 15]} /><Photo at={[43, 35, 12, 15]} /></>),
    "bottom-tabs": phone(<><Photo at={[29, 9, 12, 15]} /><Photo at={[43, 9, 12, 15]} /><Photo at={[29, 27, 12, 15]} /><Photo at={[43, 27, 12, 15]} /><Path d="M25 48h34" tone="stroke-input" />{each(4, (at) => <circle cx={31 + at * 7.4} cy="54.5" r="2" className={at === 0 ? "fill-foreground" : "fill-none stroke-foreground"} />)}</>),
  },
  talk: {
    none: top(<><Press at={[6, 7, 12, 5]} />{icons(9.5)}</>),
    ask: top(<><Press at={[6, 7, 12, 5]} />{icons(9.5)}<Path d="M46 5.5h12a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-8l-4 3z" /></>),
    call: top(<><Press at={[6, 7, 12, 5]} />{icons(9.5)}<text x="60" y="12" textAnchor="end" className="fill-foreground text-caption">017..</text></>),
  },

  cardShape: {
    plain: two((x) => <Thing x={x} y={8} w={29} h={34} />),
    box: two((x) => <><Edge at={[x, 6, 29, 52]} r={3} /><Photo at={[x + 3, 9, 23, 28]} /><Line at={[x + 4, 42, 18]} h={2} /><Title at={[x + 4, 48, 11]} h={2.5} /></>),
    tile: two((x) => <><Fill at={[x, 6, 29, 52]} r={4} tone="fill-info-surface" /><Photo at={[x, 6, 29, 32]} r={4} /><Line at={[x + 4, 43, 18]} h={2} /><Title at={[x + 4, 49, 11]} h={2.5} /></>),
    beside: <>{each(2, (at) => <><Edge at={[8, 7 + at * 27, 68, 23]} r={3} /><Photo at={[11, 10 + at * 27, 18, 17]} /><Lines x={34} y={12 + at * 27} widths={[30, 20]} gap={5} /><Title at={[34, 23 + at * 27, 14]} h={2.5} /></>)}</>,
  },
  photoShape: {
    auto: <>{([[26, 16, 32, 32], [30, 6, 24, 52], [14, 21, 56, 22]] as const).map((at) => <rect key={at[0]} x={at[0]} y={at[1]} width={at[2]} height={at[3]} rx="2" strokeDasharray="3 2" className="fill-none stroke-info" />)}</>,
    square: two((x) => <Thing x={x} y={10} w={29} h={29} />),
    tall: two((x) => <Thing x={x} y={5} w={29} h={41} />),
    wide: two((x) => <Thing x={x} y={14} w={29} h={20} />),
  },
  photoGround: {
    none: two((x) => <><Bottle x={x + 14.5} y={8} /><Line at={[x, 48, 22]} h={2} /><Title at={[x, 53, 12]} h={2} /></>),
    soft: two((x) => <><Fill at={[x, 6, 29, 38]} r={2} /><Bottle x={x + 14.5} y={8} /><Line at={[x, 48, 22]} h={2} /><Title at={[x, 53, 12]} h={2} /></>),
    tints: <>{each(3, (at) => <><Fill at={[6 + at * 25, 8, 22, 34]} r={2} tone={["fill-warning-surface", "fill-success-surface", "fill-info-surface"][at]!} /><Bottle x={17 + at * 25} y={8} /><Line at={[6 + at * 25, 47, 16]} h={2} /></>)}</>,
  },
  photoFit: {
    whole: <><Fill at={[20, 6, 44, 52]} r={2} /><Photo at={[20, 17, 44, 30]} r={0} /><Bottle x={42} y={18} scale={0.75} /></>,
    fill: <><Photo at={[20, 6, 44, 52]} /><Bottle x={42} y={11} scale={1.2} /></>,
  },
  cardButton: {
    none: <Card />,
    plus: <><Card /><circle cx="55" cy="35" r="4.5" className="fill-card stroke-foreground" /><Path d="M55 33v4M53 35h4" /></>,
    strip: <><Card /><Press at={[23, 33, 38, 6]} r={1} /></>,
    full: <><Photo at={[22, 5, 40, 32]} /><Line at={[22, 41, 28]} h={2} /><Press at={[22, 48, 40, 10]} r={2} /></>,
  },
  across: { 3: grid(3, 4), 4: grid(4, 3), 5: grid(5, 2.5), 6: grid(6, 2) },
  gap: { touching: grid(3, 1, 2, 0), close: grid(3, 4), wide: grid(3, 11) },
  cardPrice: {
    light: <><Photo at={[24, 5, 36, 34]} /><Line at={[24, 43, 28]} /><Line at={[24, 50, 14]} /></>,
    quiet: <><Photo at={[24, 5, 36, 34]} /><Line at={[24, 43, 28]} /><Title at={[24, 49.5, 15]} h={4} /></>,
    loud: <><Photo at={[24, 5, 36, 34]} /><Line at={[24, 43, 28]} /><Title at={[24, 49, 24]} h={8} /></>,
  },
  cardWords: {
    start: <><Photo at={[24, 5, 36, 36]} /><Line at={[24, 46, 26]} /><Title at={[24, 53, 14]} h={3} /></>,
    middle: <><Photo at={[24, 5, 36, 36]} /><Line at={[29, 46, 26]} /><Title at={[35, 53, 14]} h={3} /></>,
  },
  cardLine: {
    none: cardLine(null),
    facts: cardLine(<>{each(3, (at) => <Line at={[24 + at * 13, 45, 10]} tone="fill-info" />)}</>),
    pack: cardLine(<Edge at={[24, 43, 15, 6]} />),
    brand: cardLine(<Title at={[24, 45, 12]} h={2.5} />),
    colours: cardLine(<>{each(4, (at) => <Dot at={[26.5 + at * 7, 46]} r={2.5} />)}</>),
    words: cardLine(<Lines x={24} y={43} widths={[36, 28]} gap={4} />),
  },
  acrossPhone: {
    1: phone(<><Photo at={[29, 8, 26, 22]} /><Photo at={[29, 34, 26, 22]} /></>),
    2: phone(<>{each(4, (at) => <Photo at={[29 + (at % 2) * 14, 8 + Math.floor(at / 2) * 25, 12, 20]} />)}</>),
  },

  listing: {
    pictures: <>{each(6, (at) => <Thing x={7 + (at % 3) * 24.5} y={5 + Math.floor(at / 3) * 28} w={21} h={16} />)}</>,
    rows: <>{each(3, (at) => <><Photo at={[7, 6 + at * 18.5, 14, 14]} /><Lines x={26} y={8 + at * 18.5} widths={[34, 24]} gap={5} /><Title at={[67, 8 + at * 18.5, 10]} h={3} /></>)}</>,
    overview: <>{each(2, (at) => <><Title at={[7, 6 + at * 29, 20]} h={3} />{each(4, (photo) => <Photo at={[7 + photo * 18, 12 + at * 29, 15.5, 16]} />)}</>)}</>,
  },
  filters: {
    left: <>{each(3, (at) => <><Title at={[6, 8 + at * 18, 12]} h={2.5} /><Lines x={6} y={13 + at * 18} widths={[15, 11]} gap={4} /></>)}{each(4, (at) => <Photo at={[28 + (at % 2) * 26, 8 + Math.floor(at / 2) * 25, 23, 22]} />)}</>,
    drawer: <><Press at={[6, 6, 20, 8]} quiet r={4} /><Line at={[11, 9, 10]} h={2} />{each(6, (at) => <Photo at={[6 + (at % 3) * 25, 19 + Math.floor(at / 3) * 20.5, 22, 18]} />)}</>,
    above: <>{each(4, (at) => <><Press at={[6 + at * 18.5, 6, 16, 8]} quiet r={4} /><Line at={[9.5 + at * 18.5, 9, 6]} h={2} /><Path d={`m${17 + at * 18.5} 9.3 1.4 1.4 1.4-1.4`} /></>)}{each(6, (at) => <Photo at={[6 + (at % 3) * 25, 19 + Math.floor(at / 3) * 20.5, 22, 18]} />)}</>,
  },
  listingHead: {
    words: <><Title at={[7, 8, 32]} h={6} />{each(3, (at) => <Photo at={[7 + at * 24.5, 24, 21, 32]} />)}</>,
    photo: <><rect x="0" y="0" width="84" height="28" className={PHOTO} /><Title at={[7, 17, 32]} h={6} />{each(3, (at) => <Edge at={[7 + at * 24.5, 34, 21, 24]} />)}</>,
    half: <><Fill at={[0, 0, 42, 28]} /><rect x="42" y="0" width="42" height="28" className={PHOTO} /><Title at={[7, 11, 26]} h={6} />{each(3, (at) => <Edge at={[7 + at * 24.5, 34, 21, 24]} />)}</>,
  },
  listingGroups: {
    pills: <>{each(3, (at) => <><Press at={[8 + at * 23.5, 14, 21, 9]} quiet r={4.5} /><Line at={[13 + at * 23.5, 17.5, 11]} h={2} /></>)}{below}</>,
    pictures: <>{each(4, (at) => <><circle cx={15 + at * 18} cy="15" r="7" className={PHOTO} /><Line at={[10 + at * 18, 25, 10]} h={2} /></>)}{below}</>,
    words: <>{each(4, (at) => <><Line at={[8 + at * 18, 17, 13]} h={2.5} /><Path d={`M${8 + at * 18} 22h13`} tone="stroke-input" /></>)}{below}</>,
  },
  // A tall bottle in a round frame: as each place needs, cut by the frame, and whole in it.
  categoryPhotos: {
    auto: <><circle cx="24" cy="32" r="15" className={PHOTO} /><Bottle x={24} y={22} scale={0.62} /><Photo at={[46, 17, 30, 30]} /><Path d="M46 40l9-10 8 8 5-5 8 8" /></>,
    fill: <><circle cx="42" cy="32" r="21" className={PHOTO} /><svg x="21" y="11" width="42" height="42" viewBox="0 0 42 42"><Bottle x={21} y={-9} scale={1.9} /></svg></>,
    whole: <><circle cx="42" cy="32" r="21" className={PHOTO} /><Bottle x={42} y={19} scale={0.78} /></>,
  },
  listingMore: {
    button: <>{lastRow}<Press at={[24, 42, 36, 11]} quiet r={3} /><Line at={[32, 46.5, 20]} h={2} /></>,
    numbers: <>{lastRow}{each(4, (at) => <text key={at} x={24 + at * 12} y="52" textAnchor="middle" className={at === 0 ? "fill-foreground text-caption font-semibold" : "fill-muted-foreground text-caption"}>{at + 1}</text>)}</>,
    scroll: <>{each(6, (at) => <Photo at={[7 + (at % 3) * 24.5, 5 + Math.floor(at / 3) * 22, 21, 19]} />)}{each(3, (at) => <Edge at={[7 + at * 24.5, 49, 21, 20]} />)}</>,
  },

  photos: {
    left: <><Photo at={[14, 8, 35, 40]} />{each(3, (at) => <Photo at={[6, 8 + at * 10, 6, 8]} r={1} />)}{buying}</>,
    right: <><Photo at={[6, 8, 35, 40]} />{each(3, (at) => <Photo at={[43, 8 + at * 10, 6, 8]} r={1} />)}{buying}</>,
    below: <><Photo at={[6, 8, 43, 36]} />{each(3, (at) => <Photo at={[6 + at * 10, 47, 8, 8]} r={1} />)}{buying}</>,
    grid: <>{each(4, (at) => <Photo at={[6 + (at % 2) * 22.5, 8 + Math.floor(at / 2) * 25, 20.5, 23]} />)}{buying}</>,
    stack: <><Photo at={[6, 8, 43, 28]} /><Photo at={[6, 38, 43, 18]} />{buying}</>,
    slider: <><Photo at={[6, 8, 34, 44]} /><path d="M49 8h-5a2 2 0 0 0-2 2v40a2 2 0 0 0 2 2h5" className={PHOTO} />{buying}</>,
  },
  photoSize: {
    half: <><Photo at={[8, 10, 32, 42]} /><Lines x={46} y={14} widths={[28, 18]} /><Press at={[46, 28, 28, 6]} /></>,
    large: <><Photo at={[8, 10, 44, 42]} /><Lines x={57} y={14} widths={[19, 12]} /><Press at={[57, 28, 19, 6]} /></>,
    edge: <><Fill at={[0, 0, 54, 64]} tone="fill-info-surface" /><Path d="M54 0v64" tone="stroke-info" /><Lines x={60} y={14} widths={[18, 12]} /><Press at={[60, 28, 18, 6]} /></>,
  },
  optionWords: {
    soft: <>{each(3, (at) => <Press at={[12 + at * 21, 25, 17, 14]} quiet={at !== 0} r={3} />)}</>,
    joined: <>{each(3, (at) => <Press at={[13 + at * 19, 25, 19, 14]} quiet={at !== 0} r={0} />)}</>,
    pills: <>{each(3, (at) => <Press at={[12 + at * 21, 25, 17, 14]} quiet={at !== 0} r={7} />)}</>,
    list: list(),
  },
  optionColors: {
    dots: <>{each(3, (at) => <Dot at={[22 + at * 20, 32]} r={7} on={at === 0} />)}</>,
    photos: <>{each(3, (at) => <Photo at={[11 + at * 22, 22, 18, 20]} />)}</>,
    named: <>{each(3, (at) => <><Press at={[10 + at * 22, 17, 19, 30]} quiet r={3} /><Photo at={[12.5 + at * 22, 19.5, 14, 16]} r={1.5} /><Line at={[13.5 + at * 22, 40, 12]} /></>)}</>,
    words: <>{each(2, (at) => <><Press at={[12 + at * 31, 25, 28, 14]} quiet r={3} /><Line at={[18 + at * 31, 30.75, 16]} /></>)}</>,
    list: list(28),
  },
  details: {
    open: <><Title at={[10, 9, 22]} h={3} /><Lines x={10} y={17} widths={[64, 60, 64, 40]} gap={5} /><Title at={[10, 41, 18]} h={3} /><Lines x={10} y={49} widths={[64, 52]} gap={5} /></>,
    folds: <><Title at={[10, 9, 22]} h={3} /><Path d="M70 10.5h6" /><Lines x={10} y={17} widths={[56, 60, 40]} gap={5} /><Path d="M10 35h66M10 46h66M10 57h66" tone="stroke-input" /><Title at={[10, 39, 26]} h={3} /><Title at={[10, 50, 20]} h={3} /><Path d="M70 40.5h6m-3-3v6M70 51.5h6m-3-3v6" /></>,
    tabs: <><Title at={[10, 11, 16]} h={3} /><Path d="M10 19h16" width={2} /><Line at={[33, 11, 16]} h={3} /><Line at={[56, 11, 16]} h={3} /><Path d="M10 20h66" tone="stroke-input" /><Lines x={10} y={27} widths={[64, 58, 64, 36]} /></>,
    more: <><Title at={[10, 9, 22]} h={3} /><Lines x={10} y={18} widths={[64, 60, 62]} /><Title at={[10, 41, 20]} h={3} /><Path d="M10 47h20" /></>,
  },
  detailsAt: {
    beside: <><Photo at={[8, 10, 34, 40]} /><Lines x={48} y={12} widths={[28, 18]} /><Press at={[48, 25, 28, 6]} /><Lines x={48} y={37} widths={[28, 26, 28, 16]} gap={4.5} /></>,
    below: <><Photo at={[8, 8, 34, 26]} /><Lines x={48} y={11} widths={[28, 18]} /><Press at={[48, 24, 28, 6]} /><Lines x={8} y={41} widths={[68, 62, 68, 40]} gap={4.5} /></>,
  },
  buyButtons: {
    one: <Press at={[12, 27, 60, 11]} r={3} />,
    stacked: <><Press at={[12, 19, 60, 11]} r={3} /><Press at={[12, 34, 60, 11]} quiet r={3} /></>,
    side: <><Press at={[12, 27, 28, 11]} quiet r={3} /><Press at={[44, 27, 28, 11]} r={3} /></>,
  },
  facts: {
    none: <><Title at={[14, 17, 44]} h={5} /><Line at={[14, 26, 26]} /><Press at={[14, 36, 56, 9]} /></>,
    line: <><Title at={[14, 13, 44]} h={5} /><Line at={[14, 22, 26]} />{each(3, (at) => <Line at={[14 + at * 16, 30, 13]} tone="fill-info" />)}<Press at={[14, 39, 56, 9]} /></>,
    table: <>{each(3, (at) => <><Fill at={[12, 13 + at * 13, 60, 11]} r={2} tone={at % 2 ? "fill-none" : "fill-secondary"} /><Line at={[16, 17.25 + at * 13, 16]} /><Title at={[42, 17.25 + at * 13, 22]} h={2.5} /></>)}</>,
    signs: <><Path d="M10 18h64M10 46h64M32 18v28M53 18v28" tone="stroke-input" />{each(3, (at) => <><Title at={[13 + at * 21, 24, 14]} h={6} /><Line at={[13 + at * 21, 35, 11]} /></>)}</>,
  },
  buyNow: {
    false: <><Press at={[12, 24, 60, 16]} r={3} /><Path d="M35 28.5h2.5l2 7h7l1.6-5h-9.4M41 38h.1M45.500 38h.1" tone="stroke-card" /></>,
    true: <><Press at={[12, 24, 60, 16]} r={3} /><Path d="M35 32h13m-4-4 4 4-4 4" tone="stroke-card" /></>,
  },
  amount: {
    beside: <><Amount x={10} y={27} /><Press at={[36, 27, 38, 11]} r={3} /></>,
    above: <><Amount x={10} y={18} /><Press at={[10, 34, 64, 11]} r={3} /></>,
    cart: <Press at={[10, 27, 64, 11]} r={3} />,
  },
  sum: {
    false: <><Press at={[10, 24, 64, 16]} r={3} /><Line at={[31, 30.75, 22]} tone="fill-card" /></>,
    true: <><Press at={[10, 24, 64, 16]} r={3} /><Line at={[17, 30.75, 20]} tone="fill-card" /><text x="67" y="36" textAnchor="end" className="fill-card text-caption">৳890</text></>,
  },
  phonePhotos: {
    small: phone(<><Photo at={[29, 8, 26, 28]} />{each(4, (at) => <Photo at={[29 + at * 6.8, 39, 5.5, 7]} r={1} />)}<Line at={[29, 51, 18]} /></>),
    dots: phone(<><Photo at={[29, 8, 26, 34]} />{each(4, (at) => <circle cx={34.5 + at * 5} cy="46" r="1.400" className={at === 0 ? "fill-foreground" : "fill-input"} />)}<Line at={[29, 51, 18]} /></>),
    number: phone(<><Photo at={[29, 8, 26, 38]} /><Fill at={[41, 37, 12, 7]} r={3.5} tone="fill-foreground" /><Path d="M44.5 40.500h1M48.5 40.500h1.500" tone="stroke-card" /><Line at={[29, 51, 18]} /></>),
    peek: phone(<><Photo at={[29, 8, 21, 36]} /><path d="M59 8h-5a2 2 0 0 0-2 2v32a2 2 0 0 0 2 2h5" className={PHOTO} /><Line at={[29, 51, 18]} /></>),
  },
  bar: {
    none: phone(<><Photo at={[29, 8, 26, 24]} /><Lines x={29} y={37} widths={[24, 20, 25]} /></>),
    phone: phone(<><Photo at={[29, 8, 26, 20]} /><Lines x={29} y={33} widths={[24, 20]} /><Path d="M25 47h34" tone="stroke-input" /><Press at={[29, 50, 26, 7]} r={2} /></>),
    both: <><Edge at={[4, 6, 50, 52]} r={3} /><Photo at={[8, 10, 20, 22]} /><Lines x={32} y={12} widths={[17, 12]} /><Path d="M4 47h50" tone="stroke-input" /><Press at={[32, 50, 18, 5]} /><Edge at={[59, 16, 21, 42]} r={3} /><Photo at={[62, 20, 15, 14]} /><Path d="M59 48h21" tone="stroke-input" /><Press at={[62, 51, 15, 4]} r={1.5} /></>,
  },

  cartAfter: {
    drawer: <><Photo at={[5, 8, 30, 36]} /><Lines x={5} y={49} widths={[24, 16]} /><rect x="46" y="0.5" width="37.5" height="63" className="fill-card stroke-input" />{each(2, (at) => <><Photo at={[50, 8 + at * 16, 10, 12]} /><Line at={[63, 11 + at * 16, 15]} h={2} /></>)}<Press at={[50, 50, 29, 7]} /></>,
    note: <><Photo at={[5, 8, 34, 42]} /><Lines x={46} y={34} widths={[26, 18]} /><rect x="42" y="4" width="38" height="20" rx="3" className="fill-card stroke-foreground" /><Path d="m47 14 2.500 2.500 4.500-5" /><Line at={[58, 12.5, 17]} /></>,
    bar: phone(<><Photo at={[29, 8, 12, 15]} /><Photo at={[43, 8, 12, 15]} /><Photo at={[29, 27, 12, 15]} /><Photo at={[43, 27, 12, 15]} /><Fill at={[27, 46, 30, 11]} r={3} tone="fill-foreground" /><Line at={[31, 50.250, 9]} tone="fill-card" /><Line at={[46, 50.250, 7]} tone="fill-card" /></>),
    page: <>{each(3, (at) => <><Photo at={[6, 8 + at * 16, 12, 12]} /><Line at={[22, 12 + at * 16, 22]} /></>)}<Edge at={[52, 8, 27, 34]} /><Lines x={56} y={14} widths={[18, 13]} /><Press at={[56, 30, 19, 7]} /></>,
  },
  footer: {
    columns: <><Path d="M0 22h84" tone="stroke-input" />{each(4, (at) => <><Title at={[7 + at * 18.500, 29, 11]} h={2.5} /><Lines x={7 + at * 18.500} y={35} widths={[13, 10, 13]} gap={5} /></>)}</>,
    compact: <><Path d="M0 42h84" tone="stroke-input" /><Press at={[7, 50, 12, 4]} />{each(4, (at) => <Line at={[27 + at * 13, 51, 9]} h={2} />)}</>,
    large: <><Path d="M0 14h84" tone="stroke-input" />{each(4, (at) => <Lines x={7 + at * 18.500} y={20} widths={[12, 9]} gap={5} />)}<Title at={[7, 38, 70]} h={18} /></>,
  },
  footerTone: {
    page: foot("fill-card", "fill-foreground"), light: foot("fill-secondary", "fill-foreground"), dark: foot("fill-foreground", "fill-card"), brand: foot("fill-info", "fill-foreground"),
  },

  scheme: {
    // Light is light and dark is dark in a dark dashboard too: these two are what is chosen, not signs in its own colours.
    light: screen(PAPER, INK),
    dark: screen(INK, PAPER),
    system: <>{screen(PAPER, INK)}<path d="M69 9v40a3 3 0 0 1-3 3H26z" className={INK} /></>,
  },
};

/** Of the settings of a section, those that are a layout: by the name of their label (schema-form/labels.ts), then by value. */
export const SECTION_DRAWINGS: Readonly<Record<string, Readonly<Record<string, ReactNode>>>> = {
  "s.hero.layout": {
    cover: <><Photo at={[0, 8, 84, 40]} r={0} /><Title at={[8, 33, 30]} h={4} /><Press at={[8, 40, 14, 5]} /><Line at={[8, 55, 68]} /></>,
    inset: <><Photo at={[8, 8, 68, 38]} r={6} /><Title at={[15, 30, 26]} h={4} /><Press at={[15, 37, 14, 5]} /><Line at={[8, 54, 68]} /></>,
    half: <><Photo at={[0, 8, 42, 42]} r={0} /><Fill at={[42, 8, 42, 42]} /><Title at={[49, 20, 26]} h={4} /><Line at={[49, 28, 22]} /><Press at={[49, 35, 14, 5]} /></>,
    trio: <><Photo at={[6, 8, 46, 42]} /><Title at={[11, 37, 24]} h={4} /><Photo at={[56, 8, 22, 19]} /><Photo at={[56, 31, 22, 19]} /></>,
    strip: <><Photo at={[6, 8, 72, 16]} /><Title at={[12, 14, 26]} h={4} />{[0, 1, 2, 3].map((at) => <Thing key={at} x={6 + at * 18.500} y={32} w={16} h={16} />)}</>,
  },
  "s.category_tiles.style": {
    round: <>{each(4, (at) => <><circle cx={13 + at * 19.500} cy={27} r={8} className={PHOTO} /><Line at={[7 + at * 19.500, 40, 12]} h={2} /></>)}</>,
    tiles: <>{each(8, (at) => <><Photo at={[7 + (at % 4) * 18.500, 8 + Math.floor(at / 4) * 26, 14.500, 14.500]} /><Line at={[7 + (at % 4) * 18.500, 25 + Math.floor(at / 4) * 26, 11]} h={2} /></>)}</>,
    tall: <>{each(3, (at) => <><Photo at={[8 + at * 24, 6, 20, 42]} /><Line at={[8 + at * 24, 52, 14]} /></>)}</>,
    wide: <>{each(2, (at) => <><Photo at={[7 + at * 37, 12, 33, 28]} /><Line at={[7 + at * 37, 45, 20]} /></>)}</>,
  },
};

function Pointer({ x, y }: { x: number; y: number }) {
  return <path d={`M${x} ${y}l0 13 3.500-3 2.300 5 2.200-1-2.300-5h4.500z`} className="fill-card stroke-foreground" />;
}
function Bottle({ x, y, scale = 1 }: { x: number; y: number; scale?: number }) {
  return <path transform={`translate(${x} ${y}) scale(${scale})`} d="M-3 1h6v6c0 2 5 4 5 9v13a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2v-13c0-5 5-7 5-9z" className="fill-info" />;
}
function Card() {
  return <><Photo at={[22, 5, 40, 36]} /><Line at={[22, 45, 28]} h={2} /><Title at={[22, 51, 14]} h={3} /></>;
}
function Amount({ x, y }: { x: number; y: number }) {
  return <><Press at={[x, y, 22, 11]} quiet r={3} /><Path d={`M${x + 4} ${y + 5.5}h3M${x + 15} ${y + 5.5}h3m-1.500-1.500v3`} /></>;
}
function cardLine(line: ReactNode) {
  return <><Photo at={[24, 4, 36, 28]} /><Title at={[24, 36, 28]} h={3} />{line}<Title at={[24, 55, 14]} h={3} /></>;
}
function foot(ground: string, ink: string) {
  return <><Photo at={[7, 5, 70, 20]} /><Path d="M0 30h84" tone="stroke-input" /><Fill at={[0, 30, 84, 34]} tone={ground} />{each(3, (at) => <><Fill at={[8 + at * 25, 38, 16, 3]} r={1.5} tone={ink} /><Fill at={[8 + at * 25, 46, 12, 2]} r={1} tone={ink} /></>)}</>;
}
function screen(ground: string, ink: string) {
  return <><rect x="15" y="9" width="54" height="43" rx="3" className={`${ground} stroke-foreground`} /><Fill at={[21, 16, 20, 4]} r={2} tone={ink} /><Photo at={[21, 25, 18, 20]} /><Photo at={[44, 25, 18, 20]} /></>;
}

export function ChoiceDrawing({ children }: { children: ReactNode }) {
  return <svg viewBox="0 0 84 64" className="block w-full bg-card" aria-hidden="true">{children}</svg>;
}

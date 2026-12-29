// A layout's small picture, drawn from the layout itself (`ThemeLayout.sketch`,
// `storefrontLayoutSketch`): the page as a computer shows it, from the top, cut
// where the picture ends. Colours are the dashboard's: a layout is structure
// only, the shop's colours are its theme's. Beside its name it says nothing
// more to a screen reader, so it is hidden from one.
import type { ReactNode } from "react";
import { cn } from "@scalius/shared/utils";
import type { StorefrontLayoutSketch } from "@scalius/shared/storefront-theme";

const [WIDTH, HEIGHT, EDGE, GAP] = [96, 72, 6, 3.5];
const INNER = WIDTH - 2 * EDGE;

/** A strip of the page: how high it is, and what stands in it from `y`. */
interface Band {
  height: number;
  draw: (y: number) => ReactNode;
}

const SOFT = "fill-muted-foreground/25";
const INK = "fill-foreground/70";
const Box = ({ x, y, w, h, className = SOFT, r = 1.2 }: { x: number; y: number; w: number; h: number; className?: string; r?: number }) =>
  <rect x={x} y={y} width={w} height={h} rx={r} className={className} />;
const Lines = ({ x, y, w, count, step = 3 }: { x: number; y: number; w: number; count: number; step?: number }) =>
  <>{Array.from({ length: count }, (_, index) => <Box key={index} x={x} y={y + index * step} w={index === count - 1 && count > 1 ? w * 0.6 : w} h={1.4} r={0.7} />)}</>;
const Tiles = ({ x, y, w, columns, h }: { x: number; y: number; w: number; columns: number; h: number }) => {
  const width = (w - (columns - 1) * 2) / columns;
  return <>{Array.from({ length: columns }, (_, index) => <Box key={index} x={x + index * (width + 2)} y={y} w={width} h={h} />)}</>;
};

const lines = (count: number, w = INNER): Band => ({ height: count * 3 - 1.5, draw: (y) => <Lines x={EDGE} y={y} w={w} count={count} /> });
const tiles = (columns = 5, h = 11): Band => ({ height: h, draw: (y) => <Tiles x={EDGE} y={y} w={INNER} columns={columns} h={h} /> });
const table: Band = {
  height: 9,
  draw: (y) => <>{[0, 1, 2].map((row) => <g key={row}><Box x={EDGE} y={y + row * 3.6} w={22} h={1.4} r={0.7} /><Box x={EDGE + 30} y={y + row * 3.6} w={40} h={1.4} r={0.7} /></g>)}</>,
};
const stars: Band = {
  height: 4,
  draw: (y) => <>{[0, 1, 2, 3, 4].map((star) => <circle key={star} cx={EDGE + 2 + star * 5} cy={y + 2} r={1.6} className={INK} />)}<Box x={EDGE + 30} y={y + 1.2} w={26} h={1.4} r={0.7} /></>,
};

/** A product page's parts below the product. */
const MODULES: Readonly<Record<string, Band>> = {
  key_attributes: table, spec_table: table, compare_similar: tiles(4), reviews: stars, related: tiles(), recently_viewed: tiles(), policies: lines(1, 50),
};
/** A section: photos, goods, or words. */
function sectionBand(type: string): Band {
  if (/^(hero|banner|video|lookbook)/.test(type)) return { height: 14, draw: (y) => <Box x={EDGE} y={y} w={INNER} h={14} /> };
  if (/^(product|collections|category_tiles|deal|shop_by|brand|recently|endless|utility)/.test(type)) return tiles();
  return lines(2);
}

/** What stands beside the photos: name, price, choices and the button. */
const Info = ({ x, y, w, buttons = 1 }: { x: number; y: number; w: number; buttons?: number }) => (
  <>
    <Box x={x} y={y} w={w * 0.8} h={2} className={INK} />
    <Box x={x} y={y + 4.5} w={w * 0.4} h={1.8} className={INK} />
    <Tiles x={x} y={y + 9} w={w * 0.75} columns={4} h={3} />
    {Array.from({ length: buttons }, (_, index) => <Box key={index} x={x + index * (w / buttons + 0.5)} y={y + 15} w={w / buttons - 1} h={4.5} className={INK} />)}
  </>
);

type ProductSketch = Extract<StorefrontLayoutSketch, { kind: "product" }>;
const PRODUCT: Readonly<Record<ProductSketch["layout"], Band>> = {
  facts: {
    height: 26,
    draw: (y) => (
      <>
        {[0, 1, 2, 3].map((thumb) => <Box key={thumb} x={EDGE} y={y + thumb * 6.6} w={5} h={5.4} />)}
        <Box x={13} y={y} w={25} h={26} />
        <Box x={42} y={y} w={20} h={2} className={INK} />
        <Lines x={42} y={y + 5} w={20} count={6} step={3.6} />
        <rect x={67} y={y + 0.4} width={22.6} height={25} rx={1.6} className="fill-none stroke-muted-foreground/50" strokeWidth={0.8} />
        <Box x={70} y={y + 3.5} w={12} h={2} className={INK} />
        <Lines x={70} y={y + 8} w={16} count={2} />
        <Box x={70} y={y + 19} w={16.6} h={4} className={INK} />
      </>
    ),
  },
  quick: { height: 21, draw: (y) => <><Box x={20} y={y} w={26} h={21} /><Info x={51} y={y} w={25} /></> },
  looks: { height: 45, draw: (y) => <><Tiles x={EDGE} y={y} w={50} columns={2} h={21.5} /><Tiles x={EDGE} y={y + 23.5} w={50} columns={2} h={21.5} /><Info x={62} y={y} w={28} /></> },
  stage: { height: 50, draw: (y) => <><Box x={EDGE} y={y} w={50} h={30} /><Box x={EDGE} y={y + 32} w={50} h={18} /><Info x={62} y={y} w={28} buttons={2} /></> },
  order: {
    height: 42,
    draw: (y) => (
      <>
        <Box x={EDGE} y={y} w={42} h={23} /><Info x={53} y={y} w={37} />
        <rect x={28.4} y={y + 27} width={39.2} height={14.6} rx={1.6} className="fill-none stroke-muted-foreground/50" strokeWidth={0.8} />
        <Lines x={32} y={y + 30} w={32} count={2} /><Box x={32} y={y + 36} w={32} h={3.4} className={INK} />
      </>
    ),
  },
};

function listing({ view, filters }: Extract<StorefrontLayoutSketch, { kind: "collection" }>): Band[] {
  // A whole small shop on one page: its groups at the side, no filters.
  const onePage = view === "one-page";
  const side = filters === "left" || onePage ? 21 : 0;
  const [x, w] = [EDGE + side, INNER - side];
  const goods = (y: number) => {
    if (view === "rows" || onePage) return [0, 1, 2, 3, 4].map((row) => <g key={row}><Box x={x} y={y + row * 11} w={12} h={9} /><Lines x={x + 15} y={y + 1 + row * 11} w={w - 34} count={3} step={2.8} /><Box x={x + w - 14} y={y + 1 + row * 11} w={14} h={2.4} className={INK} /></g>);
    if (view === "overview") return [0, 1, 2].map((row) => <g key={row}><Box x={x} y={y + row * 19} w={18} h={1.8} className={INK} /><Tiles x={x} y={y + 4 + row * 19} w={w} columns={5} h={11} /></g>);
    return [0, 1, 2, 3].map((row) => <Tiles key={row} x={x} y={y + row * 16} w={w} columns={side ? 3 : 4} h={14} />);
  };
  return [
    { height: 2.4, draw: (y) => <Box x={EDGE} y={y} w={30} h={2.4} className={INK} /> },
    ...(side ? [] : [{ height: 3.4, draw: (y: number) => <>{Array.from({ length: 4 }, (_, pill) => <Box key={pill} x={EDGE + pill * 15} y={y} w={13} h={3.4} r={1.7} />)}</> }]),
    { height: 60, draw: (y) => <>{side ? <Lines x={EDGE} y={y} w={16} count={onePage ? 4 : 12} step={4} /> : null}{goods(y)}</> },
  ];
}

function reading(sketch: Extract<StorefrontLayoutSketch, { kind: "page" | "post" }>): Band[] {
  const width = sketch.width === "wide" ? INNER : 54;
  const x = sketch.contents ? 28 : EDGE;
  const photo = (from: number, w: number, h: number): Band => ({ height: h, draw: (y) => <Box x={from} y={y} w={w} h={h} r={from === 0 ? 0 : 1.2} /> });
  return [
    ...(sketch.image === "edge" ? [photo(0, WIDTH, 20)] : []),
    { height: 3, draw: (y) => <Box x={x} y={y} w={40} h={3} className={INK} /> },
    ...(sketch.kind === "post" && sketch.byline ? [{ height: 1.4, draw: (y: number) => <Box x={x} y={y} w={20} h={1.4} r={0.7} /> }] : []),
    ...(sketch.image === "inside" ? [photo(x, width, 18)] : sketch.image === "wide" ? [photo(EDGE, INNER, 20)] : []),
    {
      height: 50,
      draw: (y) => (
        <>
          {sketch.contents ? <Lines x={EDGE} y={y} w={15} count={5} step={3.6} /> : null}
          {sketch.headings === "folded"
            ? [0, 1, 2, 3, 4, 5].map((row) => <g key={row}><Box x={x} y={y + row * 8} w={width * 0.6} h={1.8} className={INK} /><Box x={x + width - 3} y={y + row * 8} w={3} h={1.8} /><rect x={x} y={y + row * 8 + 4.6} width={width} height={0.5} className="fill-border" /></g>)
            : <Lines x={x} y={y} w={Math.min(width, WIDTH - EDGE - x)} count={14} />}
        </>
      ),
    },
  ];
}

function bands(sketch: StorefrontLayoutSketch): Band[] {
  const [before, after] = [sketch.before.map(sectionBand), sketch.after.map(sectionBand)];
  if (sketch.kind !== "product") return [...before, ...(sketch.kind === "collection" ? listing(sketch) : reading(sketch)), ...after];
  // The sections after the product stand where its row `sections` does, else at the page's end.
  const rows = sketch.below.flatMap((module) => (module === "sections" ? after : [MODULES[module] ?? lines(3)]));
  return [...before, PRODUCT[sketch.layout], ...rows, ...(sketch.below.includes("sections") ? [] : after)];
}

export function LayoutPicture({ sketch, className }: { sketch: StorefrontLayoutSketch; className?: string }) {
  let y = sketch.kind !== "product" && sketch.kind !== "collection" && sketch.before.length === 0 && sketch.image === "edge" ? 0 : EDGE;
  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true" data-layout-picture={sketch.kind} className={cn("block aspect-4/3 shrink-0 rounded-md border bg-card", className)}>
      {bands(sketch).map((band, index) => {
        const at = y;
        y += band.height + GAP;
        return at < HEIGHT ? <g key={index}>{band.draw(at)}</g> : null;
      })}
    </svg>
  );
}

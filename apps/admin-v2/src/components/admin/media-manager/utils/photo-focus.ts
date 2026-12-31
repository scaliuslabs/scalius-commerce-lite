import type { MediaFocus, MediaGround } from "@scalius/shared/media-variants";
import { photoHeads } from "./photo-heads";
import { isUpright, smallPhoto, type SmallPhoto } from "./small-photo";

/** Width by height of the frames the store cuts photos to: a square, a card and a banner. */
const FRAMES = [1, 3 / 4, 16 / 9];
const MIDDLE = 50;
/** One head this sure makes it a photo of a person; less sure ones alone only hold the focus point back. */
const SURE = 0.5;
const POSSIBLE = 0.05;
/** One sure head weighs this many times all the rest of the photo. */
const HEAD_WEIGHT = 4;
/** The share of the photo a point at the very edge has to keep in view beyond the middle's. */
const PULL = 0.12;
/** The darkest a white ground gets in a lossy photo, and how much of a line the thing covers where it begins. */
const WHITE = 240;
const LINE_SHARE = 0.02;

type Span = [from: number, to: number];

/**
 * The point to keep in view when a frame cuts this photo. A thing on white or on nothing: the middle of its own box. A
 * scene, and a person on any ground: what keeps the most in view of heads first, then of detail, strong colour and
 * colours the photo's edge does not have. The middle whenever that is not clearly better, and whenever another point
 * could cut a head that the middle keeps.
 */
export function photoFocus(photo: Pick<ImageData, "data" | "width" | "height">, ground: MediaGround): MediaFocus {
  const small = smallPhoto(photo);
  const upright = isUpright(photo);
  const heads = ground === "scene" || upright ? photoHeads(small) : [];
  const person = heads.some((head) => head.sure >= SURE);
  if (ground !== "scene" && !person) return boxMiddle(small);

  const { width, height } = small;
  const columns = new Float64Array(width);
  const rows = new Float64Array(height);
  const seen = interest(small);
  const all = seen.reduce((sum, value) => sum + value, 0) || 1;
  seen.forEach((value, pixel) => {
    columns[pixel % width]! += value / all;
    rows[Math.floor(pixel / width)]! += value / all;
  });
  // One sure head makes the others beside it count too, each by its sureness.
  for (const head of person ? heads : []) {
    addOver(columns, [head.left, head.right], HEAD_WEIGHT * head.sure);
    addOver(rows, [head.top, head.bottom], HEAD_WEIGHT * head.sure);
  }
  const kept = person ? heads.slice(0, 1) : heads.filter((head) => head.sure > POSSIBLE);
  const shape = photo.width / photo.height;
  return {
    x: bestPlace(columns, FRAMES.filter((frame) => frame < shape).map((frame) => frame / shape), kept.map((head) => [head.left, head.right])),
    // An upright photo is one of a person more often than not: without a sure head it is not moved up or down.
    y: upright && !person ? MIDDLE
      : bestPlace(rows, FRAMES.filter((frame) => frame > shape).map((frame) => shape / frame), kept.map((head) => [head.top, head.bottom])),
  };
}

/** The middle of what is not white. */
function boxMiddle({ width, height, colour }: SmallPhoto): MediaFocus {
  const columns = new Float64Array(width);
  const rows = new Float64Array(height);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (Math.min(colour[pixel * 3]!, colour[pixel * 3 + 1]!, colour[pixel * 3 + 2]!) >= WHITE) continue;
    columns[pixel % width]! += 1 / height;
    rows[Math.floor(pixel / width)]! += 1 / width;
  }
  const middle = (lines: Float64Array) => {
    const covered = Array.from(lines.keys()).filter((line) => lines[line]! >= LINE_SHARE);
    return covered.length === 0 ? MIDDLE : Math.round(((covered[0]! + covered.at(-1)! + 1) / 2 / lines.length) * 100);
  };
  return { x: middle(columns), y: middle(rows) };
}

/** How much there is to see in each pixel: detail, strong colour, and a colour the photo's edge does not have. */
function interest({ width, height, colour, light }: SmallPhoto): Float32Array {
  const shade = (pixel: number) => ((colour[pixel * 3]! >> 5) << 6) | ((colour[pixel * 3 + 1]! >> 5) << 3) | (colour[pixel * 3 + 2]! >> 5);
  const fromEdge = (pixel: number) => {
    const [x, y] = [pixel % width, Math.floor(pixel / width)];
    return Math.min(x, y, width - 1 - x, height - 1 - y);
  };
  const everywhere = new Float32Array(512);
  const alongEdge = new Float32Array(512);
  let edge = 0;
  for (let pixel = 0; pixel < light.length; pixel += 1) {
    everywhere[shade(pixel)]! += 1;
    if (fromEdge(pixel) > 1) continue;
    alongEdge[shade(pixel)]! += 1;
    edge += 1;
  }
  return light.map((_, pixel) => {
    const detail = fromEdge(pixel) === 0 ? 0
      : Math.abs(4 * light[pixel]! - light[pixel - 1]! - light[pixel + 1]! - light[pixel - width]! - light[pixel + width]!) / 128;
    const rgb = colour.subarray(pixel * 3, pixel * 3 + 3);
    const most = Math.max(...rgb);
    const strength = most === 0 ? 0 : ((most - Math.min(...rgb)) / most) * Math.min(1, most / 80);
    const own = 1 - Math.min(1, (alongEdge[shade(pixel)]! / edge) * (light.length / everywhere[shade(pixel)]!));
    return (Math.min(1, detail) + 0.3 * Math.max(0, strength - 0.3) + 0.5 * own) ** 2;
  });
}

/** Spreads a weight evenly over a part of a side. */
function addOver(values: Float64Array, [from, to]: Span, weight: number): void {
  const first = Math.floor(from * values.length);
  const last = Math.min(values.length, Math.ceil(to * values.length));
  for (let index = first; index < last; index += 1) values[index]! += weight / (last - first);
}

/** What a frame that shows `part` of a side shows of it with the focus point at `place` percent, as CSS `object-position` does. */
const shown = (part: number, place: number): Span => [((1 - part) * place) / 100, ((1 - part) * place) / 100 + part];

/** The place along a side, 0 to 100, that keeps the most of `values` in frames showing these parts of it, and cuts none of `heads` more than the middle does. */
function bestPlace(values: Float64Array, parts: number[], heads: Span[]): number {
  if (parts.length === 0) return MIDDLE;
  const sums = new Float64Array(values.length + 1);
  values.forEach((value, index) => { sums[index + 1] = sums[index]! + value; });
  const upTo = (at: number) => {
    const whole = Math.min(values.length - 1, Math.floor(at * values.length));
    return sums[whole]! + (at * values.length - whole) * values[whole]!;
  };
  const total = sums.at(-1) || 1;
  const kept = (place: number) => parts.reduce((sum, part) => {
    const [from, to] = shown(part, place);
    return sum + (upTo(Math.min(1, to)) - upTo(from)) / total / parts.length;
  }, 0);
  let best = MIDDLE;
  let most = kept(MIDDLE);
  for (let off = 1; off <= MIDDLE; off += 1) {
    for (const place of [MIDDLE - off, MIDDLE + off]) {
      const worth = kept(place) - (PULL * off) / MIDDLE;
      if (worth > most + 1e-6) [best, most] = [place, worth];
    }
  }
  const inView = ([top, bottom]: Span, part: number, place: number) => {
    const [from, to] = shown(part, place);
    return Math.max(0, Math.min(to, bottom) - Math.max(from, top)) / (bottom - top);
  };
  const cuts = heads.some((head) => parts.some((part) => inView(head, part, best) < inView(head, part, MIDDLE) - 0.02));
  return cuts ? MIDDLE : best;
}

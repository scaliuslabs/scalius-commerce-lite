import { isUpright, type SmallPhoto } from "./small-photo";

/** A head on a photo, hair and chin included, in fractions of the photo, and how sure the finder is of it (0 to 1). */
export interface PhotoHead {
  left: number;
  top: number;
  right: number;
  bottom: number;
  sure: number;
}

/** The score from which a frame is a head more likely than not: an upright photo is mostly one of a person, a square one mostly one of a thing. */
const HEAD_UPRIGHT = 1;
const HEAD_ELSE = 2.5;
/** Face widths tried, in pixels of the small photo: each a quarter wider than the last. */
const SMALLEST = 6;
const STEP = 1.25;
/** A face is this much higher than it is wide, hairline to chin. */
const TALL = 1.3;
const MOST = 6;

/**
 * How much a frame from hairline to chin looks like a face: skin inside and none beside it (a face is an island, a wooden
 * table is not), near the top and about as large as people are photographed. The weights were fitted on half of 427
 * photos, 158 of them of people, and of upright cuts of the others, and checked on the other half.
 */
function likeness({ width, height, skin }: SmallPhoto, x: number, y: number, wide: number, high: number): number {
  const mean = (left: number, top: number, right: number, bottom: number) => skin(x + left * wide, y + top * high, x + right * wide, y + bottom * high) ?? 0;
  const face = mean(0.2, 0.3, 0.8, 0.85);
  if (face < 0.15) return -Infinity;
  const beside = (mean(-0.5, 0.1, -0.12, 0.8) + mean(1.12, 0.1, 1.5, 0.8)) / 2;
  const place = (y + high / 2) / height - 0.13;
  const size = wide / Math.min(width, height) - 0.24;
  return 4.6 * face * (1 - beside) - 20 * place * place - 30 * size * size - 0.9;
}

/**
 * The heads on a photo, surest first. It goes by colour and place alone, so it is unsure of a tan boot at the top of a
 * photo and misses the back of a head. This function is all `photoFocus` knows about people: a real face finder would
 * only have to answer it.
 */
export function photoHeads(photo: SmallPhoto): PhotoHead[] {
  const { width, height } = photo;
  const enough = isUpright(photo) ? HEAD_UPRIGHT : HEAD_ELSE;
  const frames: Array<{ x: number; y: number; wide: number; score: number }> = [];
  for (let wide = SMALLEST; wide <= Math.min(width, height) * 0.45; wide *= STEP) {
    const high = wide * TALL;
    const step = Math.max(1, wide / 6);
    for (let y = 0; y + high <= height * 0.8; y += step) {
      for (let x = 0; x + wide <= width; x += step) {
        const score = likeness(photo, x, y, wide, high);
        if (score > -1) frames.push({ x, y, wide, score });
      }
    }
  }
  frames.sort((a, b) => b.score - a.score);
  const heads: typeof frames = [];
  for (const frame of frames) {
    if (heads.length === MOST) break;
    const apart = (other: typeof frame) => Math.hypot(frame.x + frame.wide / 2 - other.x - other.wide / 2, frame.y - other.y) > Math.max(frame.wide, other.wide);
    if (heads.every(apart)) heads.push(frame);
  }
  return heads.map(({ x, y, wide, score }) => ({
    left: Math.max(0, (x - wide * 0.1) / width),
    top: Math.max(0, (y - wide * TALL * 0.35) / height),
    right: Math.min(1, (x + wide * 1.1) / width),
    bottom: Math.min(1, (y + wide * TALL * 1.05) / height),
    sure: 1 / (1 + Math.exp(-2 * (score - enough))),
  }));
}

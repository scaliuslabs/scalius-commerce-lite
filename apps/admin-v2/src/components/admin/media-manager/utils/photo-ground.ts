import type { MediaGround } from "@scalius/shared/media-variants";

/** Pixels read along the edge. */
const SAMPLES = 240;
/** Below this alpha a pixel shows nothing of its own. */
const SOLID_ALPHA = 20;
/** The lowest channel of white as a lossy photo stores it. */
const WHITE_CHANNEL = 244;

/**
 * What lies behind the thing on a photo, read from the ring of pixels 1 %
 * inside its edge (at least 2 px): nothing when more than 80 % of them are
 * clear; the page's white when at least 90 % of the solid ones are (up to a
 * tenth may be the product, which often touches an edge), or when both its
 * sides are, whatever its top and foot cut through (a person from neck to
 * knee); else a scene. A plain grey or coloured studio wall is a scene too: it
 * is not the page's white.
 */
export function photoGround({ data, width, height }: Pick<ImageData, "data" | "width" | "height">): MediaGround {
  const inset = (size: number) => Math.min(Math.max(2, Math.round(size / 100)), Math.floor((size - 1) / 2));
  const left = inset(width);
  const top = inset(height);
  const across = width - 1 - 2 * left;
  const down = height - 1 - 2 * top;
  const around = 2 * (across + down);
  /** The pixel `at` steps along the ring, clockwise from its top left corner. */
  const ring = (at: number): [number, number] => {
    if (at < across) return [left + at, top];
    if (at < across + down) return [left + across, top + at - across];
    if (at < 2 * across + down) return [left + 2 * across + down - at, top + down];
    return [left, top + around - at];
  };
  const count = Math.max(1, Math.min(SAMPLES, around));
  const seen = { ends: { solid: 0, white: 0 }, right: { solid: 0, white: 0 }, left: { solid: 0, white: 0 } };
  for (let index = 0; index < count; index += 1) {
    const at = Math.floor((index * around) / count);
    const [x, y] = ring(at);
    const part = seen[at >= 2 * across + down ? "left" : at >= across && at < across + down ? "right" : "ends"];
    const pixel = (y * width + x) * 4;
    if (data[pixel + 3]! < SOLID_ALPHA) continue;
    part.solid += 1;
    if (Math.min(data[pixel]!, data[pixel + 1]!, data[pixel + 2]!) >= WHITE_CHANNEL) part.white += 1;
  }
  const solid = seen.ends.solid + seen.right.solid + seen.left.solid;
  const white = seen.ends.white + seen.right.white + seen.left.white;
  if (count - solid > count * 0.8) return "clear";
  const isWhite = (part: { solid: number; white: number }, share: number) => part.solid > 0 && part.white >= part.solid * share;
  return white >= solid * 0.9 || (isWhite(seen.left, 0.97) && isWhite(seen.right, 0.97)) ? "white" : "scene";
}

import type { MediaFocus, MediaGround } from "@scalius/shared/media-variants";
import { photoFocus } from "./photo-focus";
import { photoGround } from "./photo-ground";

/** What is read from a photo's pixels, on one of its smaller renditions. */
export interface MeasuredPhoto {
  /** What lies behind the thing on it. */
  ground: MediaGround;
  /** The point to keep in view when a frame cuts it. */
  focus: MediaFocus;
}

/** The rendition a photo is measured on: small, and large enough that its edge is still the photo's. */
const MEASURED_WIDTH = 355;
const MEASURED_MIN_WIDTH = 200;

export function measuredWidth(widths: readonly number[]): number {
  return widths.includes(MEASURED_WIDTH) ? MEASURED_WIDTH : widths.find((width) => width >= MEASURED_MIN_WIDTH) ?? widths.at(-1)!;
}

export function measured(pixels: Pick<ImageData, "data" | "width" | "height">): MeasuredPhoto {
  const ground = photoGround(pixels);
  return { ground, focus: photoFocus(pixels, ground) };
}

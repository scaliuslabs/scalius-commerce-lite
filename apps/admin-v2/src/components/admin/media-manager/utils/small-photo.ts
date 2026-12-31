/** Mean of a map over a rectangle in pixels; null when none of it lies on the photo. */
type AreaMean = (left: number, top: number, right: number, bottom: number) => number | null;

/** A photo small enough to look at in many places: what `photoHeads` and `photoFocus` read. */
export interface SmallPhoto {
  width: number;
  height: number;
  /** Red, green and blue of each pixel, 0 to 255. */
  colour: Float32Array;
  /** How light each pixel is, 0 to 255. */
  light: Float32Array;
  /** How much a pixel looks like skin, 0 to 1, of any shade: people's skin differs in lightness and strength, hardly in hue. */
  skin: AreaMean;
}

const LONG_SIDE = 120;

/** Higher than wide, as people are photographed. */
export const isUpright = ({ width, height }: { width: number; height: number }) => height > width * 1.05;

function skinLikeness(colour: Float32Array, light: number, pixel: number): number {
  if (light < 35) return 0;
  const blue = (colour[pixel * 3 + 2]! - light) * 0.564;
  const red = (colour[pixel * 3]! - light) * 0.713;
  const strength = ((red * 0.8 - blue * 0.6) - 30) / 11;
  const hue = (red * 0.6 + blue * 0.8) / 6;
  return Math.exp(-(strength * strength + hue * hue) / 2);
}

/** Sums from the top left corner, so that a mean over any rectangle is four reads. */
function areaMean(width: number, height: number, value: (pixel: number) => number): AreaMean {
  const sums = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < width; x += 1) {
      row += value(y * width + x);
      sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1]! + row;
    }
  }
  const inside = (at: number, end: number) => Math.max(0, Math.min(end, Math.round(at)));
  return (left, top, right, bottom) => {
    const [x0, y0, x1, y1] = [inside(left, width), inside(top, height), inside(right, width), inside(bottom, height)];
    if (x1 <= x0 || y1 <= y0) return null;
    const at = (x: number, y: number) => sums[y * (width + 1) + x]!;
    return (at(x1, y1) - at(x0, y1) - at(x1, y0) + at(x0, y0)) / ((x1 - x0) * (y1 - y0));
  };
}

/** Averages a photo down to 120 pixels on its longer side, on white where it is clear. */
export function smallPhoto(photo: Pick<ImageData, "data" | "width" | "height">): SmallPhoto {
  const scale = Math.min(1, LONG_SIDE / Math.max(photo.width, photo.height));
  const width = Math.max(1, Math.round(photo.width * scale));
  const height = Math.max(1, Math.round(photo.height * scale));
  const colour = new Float32Array(width * height * 3);
  const count = new Float32Array(width * height);
  for (let y = 0; y < photo.height; y += 1) {
    const row = Math.floor((y * height) / photo.height) * width;
    for (let x = 0; x < photo.width; x += 1) {
      const from = (y * photo.width + x) * 4;
      const to = row + Math.floor((x * width) / photo.width);
      const solid = photo.data[from + 3]! / 255;
      count[to]! += 1;
      for (let channel = 0; channel < 3; channel += 1) colour[to * 3 + channel]! += photo.data[from + channel]! * solid + 255 * (1 - solid);
    }
  }
  for (let index = 0; index < colour.length; index += 1) colour[index]! /= count[Math.floor(index / 3)]!;
  const light = count.map((_, pixel) => 0.299 * colour[pixel * 3]! + 0.587 * colour[pixel * 3 + 1]! + 0.114 * colour[pixel * 3 + 2]!);
  return {
    width,
    height,
    colour,
    light,
    skin: areaMean(width, height, (pixel) => skinLikeness(colour, light[pixel]!, pixel)),
  };
}

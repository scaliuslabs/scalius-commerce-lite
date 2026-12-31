/** Pixels as a canvas hands them out: four bytes each, colour not multiplied by alpha. */
export type Pixels = Pick<ImageData, "data" | "width" | "height">;

/** How far the kernel reaches, in pixels of the smaller picture. */
const REACH = 2;

/** Catmull-Rom: as near to the original as Lanczos at the same file weight, a third less work, and hardly a halo on white. */
function kernel(distance: number): number {
  const x = Math.abs(distance);
  if (x >= 2) return 0;
  return x < 1 ? (1.5 * x - 2.5) * x * x + 1 : ((-0.5 * x + 2.5) * x - 4) * x + 2;
}

interface Weights {
  /** The first source pixel each target pixel reads. */
  first: Int32Array;
  /** Source pixels per target pixel. */
  size: number;
  /** `size` weights for each target pixel; they add up to one. */
  values: Float32Array;
}

function weightsOf(from: number, to: number): Weights {
  const scale = from / to;
  const size = Math.min(from, Math.ceil(REACH * scale) * 2 + 1);
  const first = new Int32Array(to);
  const values = new Float32Array(to * size);
  for (let target = 0; target < to; target += 1) {
    const centre = (target + 0.5) * scale - 0.5;
    const start = Math.max(0, Math.min(from - size, Math.ceil(centre - REACH * scale)));
    first[target] = start;
    let sum = 0;
    for (let step = 0; step < size; step += 1) sum += values[target * size + step] = kernel((start + step - centre) / scale);
    for (let step = 0; step < size; step += 1) values[target * size + step]! /= sum;
  }
  return { first, size, values };
}

export interface Shrinker {
  /** The next whole rows of the source, from the top. */
  add(rows: Uint8ClampedArray): void;
  /** The smaller picture, whole once every row was added. */
  pixels: Pixels & { data: Uint8ClampedArray<ArrayBuffer> };
}

/**
 * Makes a picture smaller, a few source rows at a time, so a large original is
 * never held as pixels in one piece. Colour is weighed by alpha: the colour a
 * clear pixel hides does not bleed into the edge beside it.
 */
export function shrinker(fromWidth: number, fromHeight: number, width: number, height: number): Shrinker {
  const across = weightsOf(fromWidth, width);
  const down = weightsOf(fromHeight, height);
  const data = new Uint8ClampedArray(width * height * 4);
  const stride = width * 4;
  /** The last `down.size` source rows, squeezed to the target's width: a row lies at its number modulo that. */
  const held = new Float32Array(stride * down.size);
  let source = 0;
  let done = 0;
  /** Source rows in a row, up to the last, that had no clear pixel. */
  let solid = 0;

  function squeeze(rows: Uint8ClampedArray, start: number, to: number): void {
    const { first, size, values } = across;
    let opaque = true;
    for (let at = start + 3, end = start + fromWidth * 4; at < end; at += 4) {
      if (rows[at] !== 255) { opaque = false; break; }
    }
    solid = opaque ? solid + 1 : 0;
    for (let target = 0, weight = 0; target < width; target += 1, to += 4) {
      let red = 0, green = 0, blue = 0, alpha = 0;
      let at = start + first[target]! * 4;
      if (opaque) {
        for (const end = weight + size; weight < end; weight += 1, at += 4) {
          const share = values[weight]!;
          red += rows[at]! * share;
          green += rows[at + 1]! * share;
          blue += rows[at + 2]! * share;
        }
        alpha = 255;
      } else {
        for (const end = weight + size; weight < end; weight += 1, at += 4) {
          const share = values[weight]! * rows[at + 3]!;
          red += rows[at]! * share;
          green += rows[at + 1]! * share;
          blue += rows[at + 2]! * share;
          alpha += share;
        }
        red /= 255; green /= 255; blue /= 255;
      }
      held[to] = red; held[to + 1] = green; held[to + 2] = blue; held[to + 3] = alpha;
    }
  }

  function write(target: number): void {
    const { first, size, values } = down;
    const opaque = solid >= size;
    let to = target * stride;
    for (let x = 0; x < stride; x += 4, to += 4) {
      let red = 0, green = 0, blue = 0, alpha = 0;
      let at = (first[target]! % size) * stride + x;
      for (let weight = target * size, end = weight + size; weight < end; weight += 1) {
        const share = values[weight]!;
        red += held[at]! * share;
        green += held[at + 1]! * share;
        blue += held[at + 2]! * share;
        if (!opaque) alpha += held[at + 3]! * share;
        at += stride;
        if (at >= held.length) at -= held.length;
      }
      if (opaque) {
        data[to] = red; data[to + 1] = green; data[to + 2] = blue; data[to + 3] = 255;
      } else if (alpha > 0.5) {
        const share = 255 / alpha;
        data[to] = red * share; data[to + 1] = green * share; data[to + 2] = blue * share; data[to + 3] = alpha;
      }
    }
  }

  return {
    pixels: { data, width, height },
    add(rows) {
      for (let start = 0; start < rows.length; start += fromWidth * 4, source += 1) {
        squeeze(rows, start, (source % down.size) * stride);
        while (done < height && down.first[done]! + down.size - 1 === source) {
          write(done);
          done += 1;
        }
      }
    },
  };
}

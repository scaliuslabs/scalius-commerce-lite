// `sizes` arithmetic for responsive images: the density caps that keep a
// DPR 3 phone from fetching 3x pixels, and scaling a slot to the share a photo
// fills. Pure string functions, used by the storefront's own images and by
// the app SDK's `Image`, so every theme's photos get the same phone cap.

/** Screens at or above this density are asked for about 2x, not 3x, pixels. */
const DENSITY_CAP_MEDIA = "(min-resolution: 2.5dppx)";
/** 3 x 0.666 = 1.998: just under 2x, so a slot never rounds past a ladder step. */
export const DENSITY_CAP_SCALE = "0.666";

function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < list.length; index += 1) {
    const char = list[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(list.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(list.slice(start).trim());
  return parts.filter(Boolean);
}

/** Splits one `sizes` entry into its media condition (if any) and length. */
function splitSizesEntry(entry: string): { condition: string | null; length: string } {
  let lengthStart: number;
  if (entry.endsWith(")")) {
    // A math function: walk back to the `(` that opens it, then its name.
    let depth = 0;
    let open = entry.length - 1;
    for (; open >= 0; open -= 1) {
      if (entry[open] === ")") depth += 1;
      else if (entry[open] === "(" && --depth === 0) break;
    }
    lengthStart = open;
    while (lengthStart > 0 && /[a-z-]/i.test(entry[lengthStart - 1]!)) lengthStart -= 1;
  } else {
    lengthStart = entry.lastIndexOf(" ") + 1;
  }
  const condition = entry.slice(0, lengthStart).trim();
  return { condition: condition || null, length: entry.slice(lengthStart) };
}

/** Multiply a simple slot length directly, avoiding a nested calc in every card. */
function scaledLength(length: string, factor: number): string {
  const number = (value: number) => String(Number(value.toFixed(10)));
  const linear = /^calc\(([\d.]+)vw - ([\d.]+)(px|rem)\)$/.exec(length);
  if (linear) return `calc(${number(Number(linear[1]) * factor)}vw - ${number(Number(linear[2]) * factor)}${linear[3]})`;
  const simple = /^([\d.]+)(px|vw|rem)$/.exec(length);
  if (simple) return `${number(Number(simple[1]) * factor)}${simple[2]}`;
  const inner = /^calc\((.*)\)$/.exec(length)?.[1] ?? length;
  return `calc((${inner}) * ${factor})`;
}

/**
 * `sizes` scaled by `factor`, conditions kept. A card photo drawn inside a
 * padded box (a contained photo with a margin) is narrower than the slot
 * the grid gives it; scaling by the share it fills keeps the chosen
 * rendition at the width actually drawn.
 */
export function scaleSizes(sizes: string, factor: number): string {
  return factor > 0 && factor < 1 ? scaled(sizes, () => factor) : sizes;
}

/**
 * `sizes` of a photo that covers a frame of another shape. A photo wider than
 * its frame is drawn as tall as the frame and cropped at the sides, so it
 * needs the frame's height times its own ratio, not the frame's width: asked
 * by width alone, a wide photo in a tall frame is stretched. `frame` is the
 * frame's ratio (width / height), one for every entry of `sizes` or a list
 * with each entry's own: a phone's tall frame must not make a computer fetch
 * more. `most` caps the extra width. A photo of unknown size keeps the slot.
 */
export function coverSizes(sizes: string, frame: number | readonly number[], photo: { width?: number | null; height?: number | null }, most = 2): string {
  const { width, height } = photo;
  if (!width || !height) return sizes;
  return scaled(sizes, (index) => Math.max(1, Math.min(most, width / height / (typeof frame === "number" ? frame : frame[index]!))));
}

function scaled(sizes: string, factor: (index: number) => number): string {
  return splitTopLevel(sizes).map((entry, index) => {
    const { condition, length } = splitSizesEntry(entry);
    const scale = Number(factor(index).toFixed(3));
    return `${condition ? `${condition} ` : ""}${scale === 1 ? length : scaledLength(length, scale)}`;
  }).join(", ");
}

/**
 * `sizes` that ask a DPR 3 phone for about 2x pixels. A 390px phone at DPR 3
 * would otherwise pick a ~1100px file (the 1600w rendition) for a 366px LCP
 * photo: the extra density is barely visible, but it costs 2-3x the bytes on
 * the slowest connections. Each entry is repeated first under a
 * `(min-resolution: 2.5dppx)` condition with its width scaled by 2/3, so
 * screens of DPR 2.5 and above choose as if their DPR were about 2. Other
 * screens, and browsers without the media feature, keep the original
 * entries. Only for the large LCP images; small slots keep full density.
 */
export function capSizesDensity(sizes: string): string {
  const entries = splitTopLevel(sizes);
  const capped = entries.map((entry) => {
    const { condition, length } = splitSizesEntry(entry);
    const media = condition ? `${DENSITY_CAP_MEDIA} and ${condition}` : DENSITY_CAP_MEDIA;
    return `${media} ${scaledLength(length, Number(DENSITY_CAP_SCALE))}`;
  });
  return [...capped, ...entries].join(", ");
}

/** The widest viewport the card photos' density cap covers: phones (below Tailwind's `sm`). */
export const PHONE_DENSITY_CAP_MAX_VIEWPORT_PX = 639;

/**
 * `capSizesDensity` for phones only, for the photos repeated on every card:
 * the capped copies stop at `maxViewportPx`, so a listing does not repeat
 * every desktop step twice on every card. DPR 2.5+ screens wider than that
 * (rare: some tablets and foldables) choose at their full density, still
 * bounded by the card's capped `srcset`. `sizes` whose conditions are not
 * plain `(max-width: Npx)` steps get the full cap.
 */
export function capPhoneSizesDensity(sizes: string, maxViewportPx = PHONE_DENSITY_CAP_MAX_VIEWPORT_PX): string {
  const entries = splitTopLevel(sizes);
  const capped: string[] = [];
  let covered = 0;
  for (const entry of entries) {
    if (covered >= maxViewportPx) break;
    const { condition, length } = splitSizesEntry(entry);
    const max = condition === null ? null : /^\(max-width: (\d+)px\)$/.exec(condition)?.[1];
    if (max === undefined) return capSizesDensity(sizes);
    const until = max === null ? maxViewportPx : Math.min(Number(max), maxViewportPx);
    capped.push(`${DENSITY_CAP_MEDIA} and (max-width: ${until}px) ${scaledLength(length, Number(DENSITY_CAP_SCALE))}`);
    covered = until;
  }
  return [...capped, ...entries].join(", ");
}

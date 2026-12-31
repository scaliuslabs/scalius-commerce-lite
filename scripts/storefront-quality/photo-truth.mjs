// A photo keeps its colours, whatever page colour, ground or scheme it stands on. Every photo in view is compared with
// its own FILE, drawn to the same size: not with another drawing of the page, which would share its fault. What a
// studio's white becomes is the theme's business; what the thing itself becomes is not.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const sharp = createRequire(fileURLToPath(new URL("../../apps/storefront/package.json", import.meta.url)))("sharp");

/**
 * Distances (CIE76; 2.3 is just seen side by side): of a thing from its file, on average and at its worst tenth, and of
 * a studio's white from the table it should have gone into (a white box on a coloured ground). In a full orange this
 * measure sees two to three times what the eye does, so the average may be 7.
 */
export const PHOTO_TRUTH_LIMITS = { mean: 7, worst: 14, box: 4 };
/** The least cell of the grid a photo is compared on, in CSS pixels: large enough to forgive the resizing. A large photo has about thirty cells each way. */
const CELL = 6;
/** White as a studio's photo has it, and as a lossy file stores it. */
const WHITE = 240;

/** In the page: the photos in view, where each is drawn, and which cells of it lie free. */
function photosInView({ least, smallest }) {
  const painted = (element, x, y) => {
    if (element instanceof SVGElement) return true;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    if (!/^(rgba\(.*, 0\)|transparent|oklch\(.* \/ 0\)|color\(.* \/ 0\))$/.test(style.backgroundColor) || style.backgroundImage !== "none") return true;
    if (/^(IMG|VIDEO|CANVAS|INPUT|SELECT|TEXTAREA)$/.test(element.tagName)) return true;
    for (const node of element.childNodes) {
      if (node.nodeType !== 3 || !node.data.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const box of range.getClientRects()) if (x >= box.left - 2 && x <= box.right + 2 && y >= box.top - 2 && y <= box.bottom + 2) return true;
    }
    return false;
  };
  // A badge that lets the press through to its card covers the photo all the same.
  const every = document.createElement("style");
  every.textContent = "* { pointer-events: auto !important }";
  document.head.append(every);
  const isFree = (image, x, y) => {
    for (const element of document.elementsFromPoint(x, y)) {
      if (element === image) return true;
      if (element.contains(image) || painted(element, x, y)) return false;
    }
    return false;
  };
  const brush = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const colour = (value) => { brush.clearRect(0, 0, 1, 1); brush.fillStyle = value; brush.fillRect(0, 0, 1, 1); return [...brush.getImageData(0, 0, 1, 1).data]; };
  const place = (word, room) => (word.endsWith("%") ? (parseFloat(word) / 100) * room : parseFloat(word));
  const photos = [...document.images].flatMap((image) => {
    const box = image.getBoundingClientRect();
    const style = getComputedStyle(image);
    if (!image.complete || image.naturalWidth === 0 || Math.min(box.width, box.height) < smallest || !image.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return [];
    if (/\.svg($|[?#])|^data:image\/svg/.test(image.currentSrc)) return [];
    // What is sold out is meant to be pale.
    if (image.closest('[data-option-availability="sold_out"], [data-sold-out]')) return [];
    const [w, h] = [box.width, box.height];
    const ratio = { cover: Math.max(w / image.naturalWidth, h / image.naturalHeight), contain: Math.min(w / image.naturalWidth, h / image.naturalHeight) };
    const scale = style.objectFit === "cover" ? ratio.cover : style.objectFit === "contain" ? ratio.contain : style.objectFit === "scale-down" ? Math.min(1, ratio.contain) : null;
    const [drawnW, drawnH] = scale === null ? [w, h] : [image.naturalWidth * scale, image.naturalHeight * scale];
    const [atX, atY] = style.objectPosition.split(" ");
    const drawn = { x: box.left + place(atX, w - drawnW), y: box.top + place(atY, h - drawnH), w: drawnW, h: drawnH };
    const view = { left: Math.max(0, box.left, drawn.x), top: Math.max(0, box.top, drawn.y), right: Math.min(innerWidth, box.right, drawn.x + drawnW), bottom: Math.min(innerHeight, box.bottom, drawn.y + drawnH) };
    const free = [];
    const cell = Math.max(least, 2 * Math.round(Math.min(w, h) / 60));
    for (let y = Math.ceil(view.top) + cell / 2; y + cell / 2 < view.bottom; y += cell) for (let x = Math.ceil(view.left) + cell / 2; x + cell / 2 < view.right; x += cell) {
      // Its four corners too, and one pixel round it: a header or a badge that covers half a cell covers it.
      const far = cell / 2 + 1;
      if ([[0, 0], [-far, -far], [far, -far], [-far, far], [far, far]].every(([dx, dy]) => isFree(image, x + dx, y + dy))) free.push([x, y]);
    }
    if (free.length < 40) return [];
    const holder = image.closest("[data-ground], .photo-table, [class]");
    const table = image.closest(".photo-table");
    return [{ src: image.currentSrc, drawn, cell, free, table: table ? colour(getComputedStyle(table).backgroundColor) : null, ground: image.closest("[data-ground]")?.getAttribute("data-ground") ?? null, at: `${holder?.tagName.toLowerCase() ?? "img"}.${(holder?.getAttribute("class") ?? "").split(/\s+/)[0]}`, name: image.alt || image.closest("a")?.getAttribute("aria-label") || image.closest("[data-product-id], article, li")?.innerText?.split("\n").find((line) => line.trim().length > 3) || "", box: { x: box.left, y: box.top + scrollY, w, h } }];
  });
  every.remove();
  return photos;
}

const lab = (r, g, b) => {
  const line = (channel) => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const [R, G, B] = [line(r), line(g), line(b)];
  const turn = (value) => (value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116);
  const [x, y, z] = [turn((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), turn(0.2126 * R + 0.7152 * G + 0.0722 * B), turn((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883)];
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
};

/** Which pixels of a file are the studio's: white or clear, and joined to its edge. White inside the thing stays the thing's. */
function studioOf(data, width, height) {
  const studio = new Uint8Array(width * height);
  const isStudio = (at) => data[at * 4 + 3] < 20 || Math.min(data[at * 4], data[at * 4 + 1], data[at * 4 + 2]) >= WHITE;
  const queue = [];
  const take = (at) => { if (!studio[at] && isStudio(at)) { studio[at] = 1; queue.push(at); } };
  for (let x = 0; x < width; x += 1) { take(x); take((height - 1) * width + x); }
  for (let y = 0; y < height; y += 1) { take(y * width); take(y * width + width - 1); }
  while (queue.length > 0) {
    const at = queue.pop();
    const x = at % width;
    if (x > 0) take(at - 1);
    if (x < width - 1) take(at + 1);
    if (at >= width) take(at - width);
    if (at < width * (height - 1)) take(at + width);
  }
  return studio;
}

const files = new Map();
const fileOf = (src) => {
  if (!files.has(src)) files.set(src, fetch(src).then(async (answer) => (answer.ok ? Buffer.from(await answer.arrayBuffer()) : null)).catch(() => null));
  return files.get(src);
};

const NEAR = [-2, -1, 0, 1, 2].flatMap((x) => [-2, -1, 0, 1, 2].map((y) => [x, y])).filter(([x, y]) => x || y);

/** Each photo in view with how far its thing is from its file: `mean`, `worst` (the tenth furthest away), `lighter` and `fuller` (signed). */
export async function measurePhotos(page, { smallest = 40 } = {}) {
  const photos = await page.evaluate(photosInView, { least: CELL, smallest });
  if (photos.length === 0) return [];
  const { data: seen, info } = await sharp(await page.screenshot({ animations: "disabled", caret: "hide", scale: "css" })).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const measured = [];
  for (const photo of photos) {
    const file = await fileOf(photo.src);
    if (!file) continue;
    const [width, height] = [Math.max(1, Math.round(photo.drawn.w)), Math.max(1, Math.round(photo.drawn.h))];
    const { data } = await sharp(file).ensureAlpha().resize(width, height, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
    const studio = studioOf(data, width, height);
    const away = [];
    const { cell } = photo;
    const boxed = [];
    let [lighter, fuller] = [0, 0];
    for (const [x, y] of photo.free) {
      const [own, shown, white] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      let [thing, ground] = [0, 0];
      for (let dy = -cell / 2; dy < cell / 2; dy += 1) for (let dx = -cell / 2; dx < cell / 2; dx += 1) {
        const [px, py] = [Math.floor(x + dx), Math.floor(y + dy)];
        const [fx, fy] = [Math.min(width - 1, Math.max(0, Math.round(px - photo.drawn.x))), Math.min(height - 1, Math.max(0, Math.round(py - photo.drawn.y)))];
        const inFile = fy * width + fx;
        const inShot = (py * info.width + px) * 4;
        if (studio[inFile]) { ground += 1; for (let channel = 0; channel < 3; channel += 1) white[channel] += seen[inShot + channel]; }
        if (studio[inFile] || data[inFile * 4 + 3] < 250) continue;
        thing += 1;
        for (let channel = 0; channel < 3; channel += 1) { own[channel] += data[inFile * 4 + channel]; shown[channel] += seen[inShot + channel]; }
      }
      if (ground === cell * cell && photo.ground !== "scene" && photo.table?.[3] === 255) {
        const [a, b] = [lab(...photo.table), lab(...white.map((sum) => sum / ground))];
        boxed.push(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
      }
      // Only cells the thing fills: its edge is half studio, and that half may change.
      if (thing < cell * cell) continue;
      const b = lab(...shown.map((sum) => sum / thing));
      let a = lab(...own.map((sum) => sum / thing));
      const from = (other) => Math.hypot(other[0] - b[0], other[1] - b[1], other[2] - b[2]);
      // A small photo is drawn up to two pixels beside where its file was made smaller here: the nearest of the places round it counts.
      if (from(a) > 4) for (const [mx, my] of NEAR) {
        const near = [0, 0, 0];
        let count = 0;
        for (let dy = -cell / 2; dy < cell / 2; dy += 1) for (let dx = -cell / 2; dx < cell / 2; dx += 1) {
          const at = (Math.min(height - 1, Math.max(0, Math.round(Math.floor(y + dy) - photo.drawn.y) + my)) * width + Math.min(width - 1, Math.max(0, Math.round(Math.floor(x + dx) - photo.drawn.x) + mx))) * 4;
          if (data[at + 3] < 250) continue;
          count += 1;
          for (let channel = 0; channel < 3; channel += 1) near[channel] += data[at + channel];
        }
        const other = count === cell * cell ? lab(...near.map((sum) => sum / count)) : a;
        if (from(other) < from(a)) a = other;
      }
      away.push(from(a));
      lighter += b[0] - a[0];
      fuller += Math.hypot(b[1], b[2]) - Math.hypot(a[1], a[2]);
    }
    if (away.length < 6) continue;
    away.sort((a, b) => a - b);
    const round = (value) => Math.round(value * 10) / 10;
    measured.push({ ...photo, free: undefined, cells: away.length, seam: boxed.length < 40 ? 0 : round(boxed.reduce((sum, value) => sum + value, 0) / boxed.length), mean: round(away.reduce((sum, value) => sum + value, 0) / away.length), worst: round(away[Math.floor(away.length * 0.9)]), lighter: round(lighter / away.length), fuller: round(fuller / away.length) });
  }
  return measured;
}

/** What is wrong with a photo as it is drawn, or null. */
export function photoFault({ mean, worst, lighter, fuller, seam }) {
  const { mean: most, worst: tenth, box } = PHOTO_TRUTH_LIMITS;
  if (mean > most || worst > tenth) return `${mean} from its file on average, ${worst} at its worst tenth (${lighter < -2 ? "darker" : lighter > 2 ? "washed out" : fuller < -2 ? "duller" : "tinted"}; at most ${most} and ${tenth}).`;
  if (seam > box) return `Its studio's white stands ${seam} from the ground it lies on, a box of its own (at most ${box}).`;
  return null;
}

/** The photos in view that no longer have the colours of their file, as findings of the referee. */
export async function photoFindings(page, options) {
  return (await measurePhotos(page, options)).flatMap((photo) => {
    const message = photoFault(photo);
    return message ? [{ rule: "photo-truth", at: photo.at, what: photo.name.slice(0, 60), message, box: photo.box }] : [];
  });
}

/** A studio's photo for the known cases: a dark red thing and a pale one on white, as the data of an image. */
export async function studioPhoto() {
  const thing = (left, fill) => ({ input: { create: { width: 90, height: 150, channels: 3, background: fill } }, left, top: 45 });
  const photo = await sharp({ create: { width: 240, height: 240, channels: 3, background: "#fff" } }).composite([thing(22, "#8a1f2b"), thing(128, "#e4e2de")]).png().toBuffer();
  return `data:image/png;base64,${photo.toString("base64")}`;
}

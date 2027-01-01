// The audit's design rules: what a good designer would send back, measured
// in the browser. `measureDesign` runs inside the page (Playwright serialises
// it: keep it self-contained) and returns findings, and what the pixel check
// (pixel-rules.mjs) needs: every visible text, icon and field edge.
//
// A rule stays only while it earns its place: known-cases.mjs holds, for each,
// a page it must report and a page as close as possible that it must not.

/** Every rule with the sentence a report opens it with. `fails`: the audit exits 1 on it. */
export const DESIGN_RULES = {
  "overlap": { fails: true, says: "Words or controls lie over each other." },
  "buried": { fails: true, says: "Words lie under another part of the page." },
  "cut-text": { fails: true, says: "Words are cut off by their box." },
  "squeezed-text": { fails: true, says: "Words are squeezed to about one a line, or broken inside." },
  "lines-touch": { fails: true, says: "The lines of a text touch: the script needs a taller line." },
  "long-lines": { fails: true, says: "Lines are too long to read comfortably (over 95 letters)." },
  "stray-mark": { fails: true, says: "A badge or a dot is not on its own control." },
  "tight-line": { fails: true, says: "Words touch a line drawn above or below them." },
  "sliver": { fails: true, says: "A thin strip of another ground shows between two bands." },
  "small-target": { fails: true, says: "A control's press area is smaller than a thumb (44 px) on a phone." },
  "uneven-row": { fails: true, says: "Controls in one row have different heights or sit at different heights." },
  "uneven-baseline": { fails: true, says: "Words side by side do not stand on one line." },
  "uneven-edge": { fails: true, says: "An edge is a few pixels out of line with the ones above and below it." },
  "off-scale": { fails: true, says: "A text size is not one of the theme's." },
  "too-many-styles": { fails: true, says: "One screen has too many text sizes, weights or colours." },
  "contrast": { fails: true, says: "Words, an icon or a field's edge do not stand out from what lies behind them." },
  "focus-ring": { fails: true, says: "The keyboard focus is missing, cut off or hard to see." },
  "two-next-steps": { fails: true, says: "More than one filled main button competes on one screen." },
  "next-step-hidden": { fails: true, says: "The price and buy button of a product, or the button of a page's opening, is not on the first phone screen." },
  "layout-shift": { fails: true, says: "The page jumps while it loads, or while the buyer only scrolls." },
  "covered": { fails: true, says: "A sticky bar covers what the buyer went to." },
  "corners": { fails: true, says: "A corner does not fit the corner around it." },
  "hole": { fails: true, says: "A large empty hole stands in the page." },
  "adrift": { fails: true, says: "What opens over a phone's page leaves a strip of the page under it." },
  "on-the-thing": { fails: true, says: "Words lie on a product that was photographed on white." },
  "sticks-out": { fails: true, says: "A part stands out of the row it belongs to." },
  "run-together": { fails: true, says: "The names of two links read as one." },
  "whose": { fails: true, says: "A product's button or words stand as near to the next product as to its own photo." },
  "no-air": { fails: true, says: "The last row of the page stands on the footer." },
  "cut-photo": { fails: true, says: "A product's own photo is cut although the theme shows photos whole." },
  "photo-truth": { fails: true, says: "A photo does not have the colours of its file, or its studio's white stands as a box on the ground." },
  "picture-frame": { fails: true, says: "A merchant's picture is drawn in another frame, or cut where it should show whole, than the store tells him in the editor." },
  "stretched-photo": { fails: true, says: "A photo is stretched out of its shape." },
  "paper": { fails: true, says: "A printed page shows a control nobody can press, or has lost its heading." },
  "moment-breaks": { fails: true, says: "What a button says for a moment does not stand on its one line." },
  "silent-setting": { fails: true, says: "A choice in the theme settings changes nothing on any page a buyer sees." },
};

export function measureDesign({ touch, page, state, buyBar = true, focusOnly = false }) {
  const root = document.documentElement;
  const W = root.clientWidth;
  const H = window.innerHeight;
  const rtl = root.dir === "rtl";
  const findings = [];
  const styles = new Map();
  const styleOf = (el) => styles.get(el) ?? (styles.set(el, getComputedStyle(el)), styles.get(el));
  const rects = new Map();
  /** An element's box in the page (not the screen). */
  const boxOf = (el) => {
    if (rects.has(el)) return rects.get(el);
    const r = el.getBoundingClientRect();
    const box = { l: r.left + scrollX, t: r.top + scrollY, r: r.right + scrollX, b: r.bottom + scrollY, w: r.width, h: r.height };
    rects.set(el, box);
    return box;
  };
  const round = (value) => Math.round(value * 10) / 10;
  const words = (el) => (el.getAttribute?.("aria-label") || el.textContent || el.getAttribute?.("placeholder") || el.getAttribute?.("alt") || "").replace(/\s+/g, " ").trim().slice(0, 48);

  // ── Naming the code a thing comes from ──
  /** Where the element is written (Astro marks its elements when the gallery annotates), else its own class or part. */
  const origin = (el) => {
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 6; depth += 1, node = node.parentElement) {
      const file = node.getAttribute("data-astro-source-file");
      if (file) return `${file.replace(/^.*?(apps|packages|plugins)\//, "$1/")}:${(node.getAttribute("data-astro-source-loc") ?? "").split(":")[0]}`;
      const own = [...node.classList].find((name) => /^(?:noor|pc|cart|order|checkout|account|catalog|product|filter|mobile|footer|header|buy|sx)-/.test(name));
      if (own && depth < 4) return `.${own}`;
      const part = node.getAttributeNames().find((name) => /^data-(?:part|sx-buy|buy-part|slot|theme-component)$/.test(name));
      if (part) return `[${part}="${node.getAttribute(part)}"]`;
    }
    return el.tagName.toLowerCase() + (el.classList.length ? `.${[...el.classList].filter((name) => !name.includes(":")).slice(0, 3).join(".")}` : "");
  };
  const add = (rule, el, message, box = boxOf(el), detail = {}) => {
    findings.push({ rule, at: origin(el), what: words(el), message, box: { x: round(box.l), y: round(box.t), w: round(box.r - box.l), h: round(box.b - box.t) }, ...detail });
  };

  // ── What is visible ──
  /** What the buyer opened over the page (a menu, a sheet, a dialog): while it is there, it alone is judged. */
  const overlays = [...document.querySelectorAll("dialog[open],[role=dialog][aria-modal=true],[popover]:popover-open")]
    .filter((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !el.closest("[aria-hidden=true],[inert]") && el.getBoundingClientRect().width > 40 && el.getBoundingClientRect().height > 40);
  // Of several the one a finger meets: one that is still leaving, or lies under another, stands later in the markup as often as not.
  const front = overlays.findLast((el) => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    const [x, y] = [(Math.max(0, left) + Math.min(W, right)) / 2, (Math.max(0, top) + Math.min(H, bottom)) / 2];
    return el.contains(document.elementFromPoint(x, y));
  }) ?? overlays.at(-1) ?? null;
  const seenCache = new Map();
  const seen = (el) => {
    if (seenCache.has(el)) return seenCache.get(el);
    let ok = (!front || front.contains(el) || el.contains(front)) && el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: false });
    // Words for screen readers only.
    for (let node = el, depth = 0; ok && node && depth < 4; node = node.parentElement, depth += 1) {
      const style = styleOf(node);
      if (style.position !== "absolute" && style.position !== "fixed") continue;
      const box = boxOf(node);
      if (box.w <= 1.5 || box.h <= 1.5 || /inset\(50%|rect\(0/.test(style.clipPath) || /rect\((?:0|1)px/.test(style.clip)) ok = false;
    }
    seenCache.set(el, ok);
    return ok;
  };
  const alphaOf = (color) => {
    const parts = /rgba?\(([^)]+)\)/.exec(color);
    if (!parts) return color === "transparent" ? 0 : 1;
    const values = parts[1].split(/[,/ ]+/).filter(Boolean);
    return values.length > 3 ? Number(values[3]) : 1;
  };
  /** The colours a CSS colour is, whatever its syntax (oklab, color-mix): drawn once on a canvas. */
  const canvas = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  const colours = new Map();
  const rgba = (color) => {
    if (colours.has(color)) return colours.get(color);
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = "#000";
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
    const value = [r, g, b, a / 255];
    colours.set(color, value);
    return value;
  };
  const luminance = ([r, g, b]) => {
    const [x, y, z] = [r, g, b].map((channel) => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * x + 0.7152 * y + 0.0722 * z;
  };
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const over = (top, under) => top.slice(0, 3).map((channel, index) => channel * top[3] + under[index] * (1 - top[3]));
  const edgeWidth = (style, side) => (style[`border${side}Style`] === "none" ? 0 : Number.parseFloat(style[`border${side}Width`]) * (rgba(style[`border${side}Color`])[3] > 0.05 ? 1 : 0));
  const paintCache = new Map();
  /** Whether the element draws a box of its own: a fill or an edge on all sides. */
  const paints = (el) => {
    if (paintCache.has(el)) return paintCache.get(el);
    const style = styleOf(el);
    const fill = rgba(style.backgroundColor)[3] > 0.05 || style.backgroundImage !== "none";
    const edge = ["Top", "Right", "Bottom", "Left"].every((side) => edgeWidth(style, side) > 0);
    const value = fill || edge;
    paintCache.set(el, value);
    return value;
  };
  /** The colour behind an element's outside edge, walking up to the first solid fill; null over a picture. */
  const groundOf = (el) => {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const style = styleOf(node);
      if (style.backgroundImage !== "none" && node !== el) return null;
      const fill = rgba(style.backgroundColor);
      if (fill[3] > 0) layers.push(fill);
      if (fill[3] >= 0.99) break;
    }
    let ground = [255, 255, 255];
    for (const layer of layers.reverse()) ground = over(layer, ground);
    return ground;
  };

  // ── Clipping and layers ──
  const clipCache = new Map();
  /** The ancestors that cut an element, nearest first. */
  const clipsOf = (el) => {
    if (clipCache.has(el)) return clipCache.get(el);
    const parent = el.parentElement;
    const up = parent ? clipsOf(parent) : [];
    const style = styleOf(el);
    const cuts = el !== document.body && el !== root && (style.overflowX !== "visible" || style.overflowY !== "visible");
    const value = style.position === "fixed" ? (cuts ? [el] : []) : cuts ? [el, ...up] : up;
    clipCache.set(el, value);
    return value;
  };
  const visiblePart = (box, el) => {
    let { l, t, r, b } = box;
    for (const clip of clipsOf(el)) {
      const c = boxOf(clip);
      const style = styleOf(clip);
      if (style.overflowX !== "visible") { l = Math.max(l, c.l); r = Math.min(r, c.r); }
      if (style.overflowY !== "visible") { t = Math.max(t, c.t); b = Math.min(b, c.b); }
    }
    return { l, t, r, b, w: r - l, h: b - t };
  };
  const layerCache = new Map();
  /** What an element is drawn on: the page, or something that floats over it on purpose. */
  const layerOf = (el) => {
    if (layerCache.has(el)) return layerCache.get(el);
    const style = styleOf(el);
    const box = boxOf(el);
    // (An open panel of a bar, a filter's or a menu's, is one when it paints its own ground: without one its words lie on others.)
    const floats = style.position === "fixed" || style.position === "sticky" || el.matches("dialog,[popover],[role=dialog],[role=menu],[role=listbox],[data-part=floating]")
      || (style.position === "absolute" && paints(el) && (box.w * box.h > W * H * 0.2 || (Number(style.zIndex) > 0 && el.parentElement?.matches("details[open]"))));
    const value = floats ? el : el.parentElement ? layerOf(el.parentElement) : null;
    layerCache.set(el, value);
    return value;
  };
  /** Whether the point the buyer sees there is the element (its own words, a part of it, or what holds it). */
  const onTop = (el, x, y) => {
    const [vx, vy] = [x - scrollX, y - scrollY];
    if (vx < 0 || vy < 0 || vx >= W || vy >= H) return null;
    const hit = document.elementFromPoint(vx, vy);
    if (!hit) return null;
    if (el.contains(hit) || hit.contains(el)) return true;
    // A stretched link over its own card, or a label over its field, hides nothing.
    const style = getComputedStyle(hit);
    return rgba(style.backgroundColor)[3] < 0.05 && style.backgroundImage === "none" && layerOf(hit) === layerOf(el) && !hit.matches("img,video,canvas") ? true : hit;
  };

  // ── Texts ──
  const pen = new OffscreenCanvas(8, 8).getContext("2d");
  const metrics = new Map();
  const inkOf = (style, text) => {
    const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const shown = style.textTransform === "uppercase" ? text.toUpperCase() : text;
    const key = `${font}|${shown}`;
    if (!metrics.has(key)) {
      pen.font = font;
      const m = pen.measureText(shown.slice(0, 240));
      metrics.set(key, { ascent: m.fontBoundingBoxAscent, descent: m.fontBoundingBoxDescent, top: m.actualBoundingBoxAscent, bottom: m.actualBoundingBoxDescent, width: m.width });
    }
    return metrics.get(key);
  };
  const scriptOf = (text) => (/[\u0980-\u09f1]/.test(text) ? "bangla" : /[\u0600-\u06ff]/.test(text) ? "arabic" : "latin");
  const texts = [];
  /** Words of which no line shows at all: what scrolls, folds or slides has them, a box that is too low has them too. */
  const hidden = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!/\S/.test(node.data)) continue;
    const el = node.parentElement;
    if (!el || el.closest("script,style,noscript,template,option,title,svg") || !seen(el)) continue;
    const style = styleOf(el);
    if (rgba(style.color)[3] < 0.05 || Number.parseFloat(style.fontSize) < 1) continue;
    // The first letter in the frame of a product without a photo is its picture, not a word: a button lies on it as on a photo.
    if ([...node.data.trim()].length === 1 && el.closest("[aria-hidden=true]") && el.closest("[data-empty],.photo-table,.no-photo,.cats-photo")) continue;
    range.selectNodeContents(node);
    const lines = [];
    for (const r of range.getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const box = { l: r.left + scrollX, t: r.top + scrollY, r: r.right + scrollX, b: r.bottom + scrollY };
      const last = lines.at(-1);
      // Runs of one line (bidi, links) join.
      if (last && Math.abs(last.t - box.t) < 2) { last.l = Math.min(last.l, box.l); last.r = Math.max(last.r, box.r); } else lines.push(box);
    }
    if (lines.length === 0) continue;
    const text = node.data.replace(/\s+/g, " ").trim();
    const size = Number.parseFloat(style.fontSize);
    const ink = inkOf(style, text);
    const shownLines = lines.map((line) => {
      const baseline = line.t + ((line.b - line.t) - (ink.ascent + ink.descent)) / 2 + ink.ascent;
      const mark = { l: line.l, r: line.r, t: baseline - ink.top, b: baseline + ink.bottom, baseline };
      const part = visiblePart(mark, el);
      return { ...mark, part, line };
    });
    const visible = shownLines.filter(({ part }) => part.w > 1.5 && part.h > 2);
    if (visible.length === 0) { hidden.push({ el, text, lines: shownLines }); continue; }
    texts.push({ el, text, size, weight: Number(style.fontWeight), style, ink, lines: shownLines, visible, layer: layerOf(el), script: scriptOf(text) });
  }
  const blockOf = (el) => { let node = el; while (node.parentElement && /^inline/.test(styleOf(node).display) && styleOf(node).display !== "inline-flex" && styleOf(node).display !== "inline-grid") node = node.parentElement; return node; };

  // ── Controls ──
  const CONTROL = "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=tab],[role=switch],[role=checkbox],[role=radio],[role=option],[role=combobox]";
  const controls = [...document.querySelectorAll(CONTROL)].filter((el) => {
    if (el.matches(":disabled")) return seen(el);
    return seen(el) && !el.closest("[inert]");
  });
  const inOpenLayer = (el) => {
    const box = visiblePart(boxOf(el), el);
    if (box.w < 1 || box.h < 1) return false;
    const top = onTop(el, (box.l + box.r) / 2, (box.t + box.b) / 2);
    return top === null || top === true;
  };
  const inlineInText = (el) => {
    if (styleOf(el).display !== "inline") return false;
    const block = blockOf(el.parentElement ?? el);
    return (block.textContent ?? "").trim().length > (el.textContent ?? "").trim().length + 8;
  };

  if (focusOnly) return { findings, texts: [], icons: [], fields: [] };

  // ── overlap ──
  const marks = [...document.querySelectorAll("body *")].filter((el) => {
    if (el.matches("svg *") || !seen(el)) return false;
    const box = boxOf(el);
    if (box.w < 7 || box.h < 7 || box.w > 72 || box.h > 72) return false;
    // A fade at the end of a row that scrolls is there to lie over it.
    return el.matches("svg,img") || (el.childElementCount === 0 && !/\S/.test(el.textContent ?? "") && paints(el) && !/gradient/.test(styleOf(el).backgroundImage));
  });
  const boxes = [
    // A photo that is a link takes a badge on it; a button does not.
    ...controls.filter((el) => paints(el) && !el.matches("input[type=radio],input[type=checkbox]") && !(boxOf(el).h > 80 && el.querySelector("img,svg,picture"))).map((el) => ({ el, kind: "control" })),
    ...marks.map((el) => ({ el, kind: "mark" })),
  ].map((each) => ({ ...each, box: visiblePart(boxOf(each.el), each.el), layer: layerOf(each.el) })).filter(({ box }) => box.w > 3 && box.h > 3);
  const meet = (a, b) => ({ x: Math.min(a.r, b.r) - Math.max(a.l, b.l), y: Math.min(a.b, b.b) - Math.max(a.t, b.t) });
  const strips = texts.flatMap((text) => text.visible.map(({ part }) => ({ text, box: part })));
  strips.sort((a, b) => a.box.t - b.box.t);
  // What lies in another layer (a header over the page that slides under it) hides what is below it, unless one sees
  // through it: then both are read at once, whatever layer they are in.
  const solid = (el) => el.matches("img,video") || (rgba(styleOf(el).backgroundColor)?.[3] ?? 0) > 0.85;
  const through = (a, b, meets) => {
    const [x, y] = [(meets.l + meets.r) / 2, (meets.t + meets.b) / 2 - scrollY];
    if (y < 0 || y > H) return false;
    const stack = document.elementsFromPoint(x, y);
    const [p, q] = [a, b].map((el) => stack.findIndex((each) => each === el || el.contains(each)));
    if (p < 0 || q < 0) return false;
    const lower = p > q ? a : b;
    return !stack.slice(0, Math.max(p, q)).some((each) => solid(each) && !each.contains(lower));
  };
  const overlapSeen = new Set();
  const reportOverlap = (a, b, box, message) => {
    const key = `${origin(a)}|${origin(b)}`;
    if (overlapSeen.has(key)) return;
    overlapSeen.add(key);
    add("overlap", a, message, box);
  };
  for (let i = 0; i < strips.length; i += 1) {
    const a = strips[i];
    for (let j = i + 1; j < strips.length && strips[j].box.t < a.box.b - 2; j += 1) {
      const b = strips[j];
      if (a.text === b.text) continue;
      const { x, y } = meet(a.box, b.box);
      const least = Math.min(3, 0.25 * Math.min(a.box.b - a.box.t, b.box.b - b.box.t));
      if (x <= 2.5 || y <= least) continue;
      // Runs of one line cannot lie over each other (right-to-left text only interleaves their boxes).
      if (blockOf(a.text.el) === blockOf(b.text.el)) continue;
      if (a.text.layer !== b.text.layer && !through(a.text.el, b.text.el, { l: Math.max(a.box.l, b.box.l), r: Math.min(a.box.r, b.box.r), t: Math.max(a.box.t, b.box.t), b: Math.min(a.box.b, b.box.b) })) continue;
      reportOverlap(a.text.el, b.text.el, { l: Math.min(a.box.l, b.box.l), t: Math.min(a.box.t, b.box.t), r: Math.max(a.box.r, b.box.r), b: Math.max(a.box.b, b.box.b) }, `"${a.text.text.slice(0, 40)}" runs ${round(Math.min(x, y))} px over "${b.text.text.slice(0, 40)}".`);
    }
    for (const mark of boxes) {
      if (mark.layer !== a.text.layer || mark.el.contains(a.text.el) || a.text.el.contains(mark.el)) continue;
      const { x, y } = meet(a.box, mark.box);
      if (x <= 2.5 || y <= 2.5) continue;
      // A count on its own icon, a label in its own field.
      const own = a.text.el.closest(`${CONTROL},label`);
      if (own && (own.contains(mark.el) || own.control === mark.el) && (mark.kind === "control" || /^\p{N}*\+?$/u.test(a.text.text))) continue;
      const inside = a.box.l >= mark.box.l - 1 && a.box.r <= mark.box.r + 1 && a.box.t >= mark.box.t - 1 && a.box.b <= mark.box.b + 1;
      // A row's arrow stands on the thing its edge cuts: that one is whole after the press.
      if (mark.el.closest(".rail-arrow,.gallery-strip-step")) continue;
      // Words on their own dot, and a currency sign or unit set inside its field.
      if (inside && (mark.kind === "mark" || mark.el.matches("input,select,textarea"))) continue;
      reportOverlap(a.text.el, mark.el, { l: Math.min(a.box.l, mark.box.l), t: Math.min(a.box.t, mark.box.t), r: Math.max(a.box.r, mark.box.r), b: Math.max(a.box.b, mark.box.b) }, `"${a.text.text.slice(0, 40)}" runs ${round(Math.min(x, y))} px over ${mark.kind === "control" ? `the control "${words(mark.el)}"` : "the dot, icon or picture beside it"}.`);
    }
  }
  const drawn = boxes.filter(({ kind }) => kind === "control");
  for (let i = 0; i < drawn.length; i += 1) for (let j = i + 1; j < drawn.length; j += 1) {
    const [a, b] = [drawn[i], drawn[j]];
    if (a.layer !== b.layer || a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const { x, y } = meet(a.box, b.box);
    if (x <= 2.5 || y <= 2.5) continue;
    // A row's arrow stands on the thing its edge cuts (.rail): that one is whole after the press.
    if ([a.el, b.el].some((el) => el.matches(".rail-arrow,.gallery-strip-step"))) continue;
    // A control inside another's box (a clear button in its search field, a heart on its card).
    const inside = (p, q) => p.l >= q.l - 1 && p.r <= q.r + 1 && p.t >= q.t - 1 && p.b <= q.b + 1;
    if (inside(a.box, b.box) || inside(b.box, a.box)) continue;
    reportOverlap(a.el, b.el, { l: Math.min(a.box.l, b.box.l), t: Math.min(a.box.t, b.box.t), r: Math.max(a.box.r, b.box.r), b: Math.max(a.box.b, b.box.b) }, `The controls "${words(a.el)}" and "${words(b.el)}" overlap by ${round(Math.min(x, y))} px.`);
  }

  // ── cut-text, squeezed-text, lines-touch, long-lines ──
  const blocks = new Map();
  for (const text of texts) {
    const block = blockOf(text.el);
    if (!blocks.has(block)) blocks.set(block, []);
    blocks.get(block).push(text);
    const moved = (el, until) => { for (let node = el; node && node !== until; node = node.parentElement) if (styleOf(node).transform !== "none" || styleOf(node).animationName !== "none") return true; return false; };
    const important = Boolean(text.el.closest("button,a[data-theme-component],[data-buy-part=price],[data-cart-total],label,h1")) || /[৳$€£]\s?[\d,০-৯]+/.test(text.text);
    for (const line of text.lines) {
      const height = line.b - line.t;
      let done = false;
      // What scrolls is not cut: a rail's next card, a list under its bar.
      const scrolls = { X: false, Y: false };
      for (const clip of clipsOf(text.el)) {
        const style = styleOf(clip);
        const c = boxOf(clip);
        for (const axis of ["X", "Y"]) scrolls[axis] ||= /auto|scroll/.test(style[`overflow${axis}`]);
        const hides = (axis) => !scrolls[axis] && /hidden|clip/.test(style[`overflow${axis}`]);
        if (moved(text.el, clip)) break;
        if (hides("X") && (line.r > c.r + 1.5 || line.l < c.l - 1.5) && line.part.w > 1.5 && line.part.h > height * 0.5) {
          const dots = style.textOverflow === "ellipsis" && style.whiteSpace.includes("nowrap");
          const lost = Math.max(line.r - c.r, c.l - line.l);
          // A name shortened with dots is a choice; a price, a button's or a field's words never are.
          if (!dots || (important && lost > 4)) add("cut-text", text.el, `"${text.text.slice(0, 60)}" loses ${round(lost)} px at its side${dots ? " behind dots" : ""}.`, line.part);
          done = true;
        } else if (hides("Y") && line.part.w > 1.5) {
          const lost = Math.max(line.b - c.b, c.t - line.t);
          const kept = line.part.h / height;
          if (lost > 1 && kept > 0.35) { add("cut-text", text.el, `"${text.text.slice(0, 60)}" loses ${round(lost)} px of its letters at the ${line.b > c.b ? "bottom" : "top"}.`, line.part); done = true; }
        }
        if (done) break;
      }
      if (done) break;
    }
  }
  // A button, a badge or a field is cut by the box it stands in, with its words or without: nothing scrolls there and no number of lines was asked for.
  const cutBy = (el, box) => {
    for (const clip of clipsOf(el)) {
      const style = styleOf(clip);
      if (/auto|scroll/.test(style.overflowY) || style.webkitLineClamp !== "none" || styleOf(clip).position === "fixed") return null;
      if (!/hidden|clip/.test(style.overflowY)) continue;
      const c = boxOf(clip);
      // Folded away, or a slide that waits at the side.
      if (c.h < 24 || box.l >= c.r || box.r <= c.l) return null;
      if (box.b > c.b + 1.5 && box.t < c.b + 72) return { clip, lost: Math.min(box.b - c.b, box.b - box.t) };
    }
    return null;
  };
  const still = (el) => { for (let node = el; node && node !== document.body; node = node.parentElement) if (styleOf(node).transform !== "none" || styleOf(node).animationName !== "none" || styleOf(node).maxHeight !== "none") return false; return true; };
  const cutBoxes = new Set();
  for (const { el, text } of [...texts, ...hidden]) {
    const mark = [el, el.parentElement, el.parentElement?.parentElement].find((node) => node && paints(node) && boxOf(node).h <= 80 && boxOf(node).h > 12 && boxOf(node).w < W * 0.98);
    const box = mark && boxOf(mark);
    const cut = mark && !cutBoxes.has(mark) && still(mark) ? cutBy(mark, box) : null;
    if (!cut || cut.lost <= 2) continue;
    cutBoxes.add(mark);
    const base = boxOf(cut.clip);
    add("cut-text", mark, `"${text.slice(0, 60)}" stands on a mark that loses ${round(cut.lost)} of its ${round(box.h)} px at the foot of its box.`, { ...box, t: Math.min(box.t, base.b - 4), b: base.b });
  }
  for (const { el, text, lines } of hidden) {
    const cut = lines[0].line.r - lines[0].line.l > 1.5 && still(el) && !el.closest(".sr-only,[inert]") ? cutBy(el, lines[0]) : null;
    // A sign that stands for its word where there is no room for both.
    const control = el.closest("a,button");
    // What a button leaves out on purpose where it finds no room (the sum beside the word): the page says it elsewhere.
    if (el.closest("[data-gives-way]")) continue;
    if (cut && control?.contains(cut.clip) && [...control.querySelectorAll("svg,img")].some((sign) => visiblePart(boxOf(sign), sign).h > 12)) continue;
    if (!cut || lines[0].t > boxOf(cut.clip).b + 48 || [...cutBoxes].some((mark) => mark.contains(el))) continue;
    const base = boxOf(cut.clip);
    add("cut-text", el, `"${text.slice(0, 60)}" is not seen at all: it starts under the foot of its box.`, { ...lines[0], t: base.b - 4, b: base.b });
  }
  // Nothing with a ground of its own lies over the feet of a title's letters, whichever word it is this time.
  for (const text of texts.filter(({ el }) => el.closest("h1,h2,h3"))) {
    const title = text.el.closest("h1,h2,h3"), line = text.visible.at(-1);
    const foot = line.baseline + inkOf(text.style, text.script === "bangla" ? "কৃতু" : "gjpqy").bottom - 1;
    const stack = document.elementsFromPoint(line.l + Math.min((line.r - line.l) / 2, 24) - scrollX, foot - scrollY);
    const own = stack.findIndex((el) => el.contains(title) || title.contains(el));
    // What scrolls goes under what stands still.
    const scroller = (el) => { for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) if (/auto|scroll/.test(styleOf(node).overflowY)) return node; return null; };
    // (A press area that reaches past its own control paints nothing there.)
    const drawnThere = (el) => { const { top, bottom } = el.getBoundingClientRect(); return foot - scrollY >= top && foot - scrollY <= bottom; };
    const over = stack.slice(0, Math.max(0, own)).filter((el) => scroller(el) === scroller(title) && drawnThere(el)).find((el) => rgba(styleOf(el).backgroundColor)[3] > 0.95);
    if (over && !/fixed|sticky/.test(layerOf(over) === layerOf(title) ? styleOf(over).position : "fixed")) add("cut-text", text.el, `"${text.text.slice(0, 60)}" has the foot of its letters under ${over.tagName.toLowerCase()}.${over.className}.`, line.part);
  }
  for (const [block, own] of blocks) {
    const text = own.map((each) => each.text).join(" ");
    const main = own.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    const tops = [...new Set(own.flatMap((each) => each.visible.map((line) => Math.round(line.baseline))))].sort((a, b) => a - b).filter((top, index, all) => index === 0 || top - all[index - 1] > 4);
    const box = visiblePart(boxOf(block), block);
    const tokens = text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
    const inline = own.every((each) => blockOf(each.el) === block);
    // (Four large words of a headline stand well one under the other.)
    const headline = tokens.length <= 4 && main.size >= 24;
    if (tops.length >= 3 && tokens.length >= 3 && !headline && inline && tokens.length / tops.length < 1.4 && text.length / tokens.length < 14 && !own.some((each) => each.el.matches("br") || each.style.whiteSpace.startsWith("pre")) && !block.querySelector("br,li,p,div")) {
      add("squeezed-text", block, `${tokens.length} words on ${tops.length} lines in ${Math.round(box.w)} px: "${text.slice(0, 60)}".`, box);
    }
    if (main.lines.length >= 2) {
      // A word wider than its whole line is broken inside or runs out.
      const width = Math.max(...main.lines.map((line) => line.r - line.l));
      const style = styleOf(block);
      const room = boxOf(block).w - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
      const long = main.text.split(/[\s\u200b/–—-]+/).filter((word) => word.length > 3 && (word.length < 12 || room >= 88) && !/@|\.\w+\//.test(word)).find((word) => inkOf(main.style, word).width > Math.max(room, width) + 2);
      if (long && /break|anywhere/.test(`${main.style.overflowWrap} ${main.style.wordBreak}`)) add("squeezed-text", block, `"${long}" does not fit its ${Math.round(room)} px line and is broken inside the word.`, box);
      const leading = main.lines[1].line.t - main.lines[0].line.t;
      const tall = main.ink.top + main.ink.bottom;
      if (leading > 4 && tall > leading + 0.75 && main.text.length > 12) add("lines-touch", block, `Lines ${round(leading)} px apart hold letters ${round(tall)} px tall (${main.script}, ${round(main.size)} px).`, box);
    }
    if (W >= 768 && tops.length >= 3 && text.length / tops.length > 95 && inline) add("long-lines", block, `${Math.round(text.length / tops.length)} letters a line, ${Math.round(box.w)} px wide.`, box);
  }

  // ── stray-mark: a badge or dot that hangs outside the control that holds it ──
  for (const el of document.querySelectorAll("a *, button *, label *, [role=button] *")) {
    const style = styleOf(el);
    if (style.position !== "absolute" || !seen(el) || !paints(el)) continue;
    const box = boxOf(el);
    if (box.w > 40 || box.h > 40 || box.w < 4) continue;
    const holder = el.closest("a,button,label,[role=button]");
    const own = boxOf(holder);
    const gap = Math.max(own.l - box.r, box.l - own.r, own.t - box.b, box.t - own.b);
    const icon = [...holder.querySelectorAll("svg,img")].filter(seen).map(boxOf);
    const near = icon.length === 0 ? 0 : Math.min(...icon.map((each) => Math.max(each.l - box.r, box.l - each.r, each.t - box.b, box.t - each.b)));
    if (gap > 1 || (near > 4 && /^\s*\p{N}+\+?\s*$/u.test(el.textContent ?? ""))) add("stray-mark", el, `The mark stands ${round(Math.max(gap, near))} px away from what it marks ("${words(holder)}").`, box);
  }

  // A label on a photo lies on the photo that is drawn, not on the air beside it (unless its frame is a ground of its own).
  for (const image of document.querySelectorAll("img")) {
    const style = styleOf(image);
    if (style.objectFit !== "contain" || !image.naturalWidth || !seen(image)) continue;
    const box = boxOf(image);
    if (box.w < 80) continue;
    let frame = image.parentElement;
    while (frame && styleOf(frame).position === "static") frame = frame.parentElement;
    let grounded = paints(image);
    for (let node = image.parentElement; node && frame?.contains(node); node = node.parentElement) grounded ||= paints(node);
    if (!frame || grounded) continue;
    const scale = Math.min(box.w / image.naturalWidth, box.h / image.naturalHeight);
    const [w, h] = [image.naturalWidth * scale, image.naturalHeight * scale];
    const drawn = { l: (box.l + box.r - w) / 2, r: (box.l + box.r + w) / 2, t: (box.t + box.b - h) / 2, b: (box.t + box.b + h) / 2 };
    for (const mark of frame.children) {
      if (mark.contains(image) || styleOf(mark).position !== "absolute" || !seen(mark) || !paints(mark) || boxOf(mark).w > box.w * 0.6) continue;
      const own = boxOf(mark);
      const out = Math.max(drawn.l - own.l, own.r - drawn.r, drawn.t - own.t, own.b - drawn.b);
      if (out > 4 && own.b > box.t && own.t < box.b) add("stray-mark", mark, `The label hangs ${round(out)} px beside the photo that is drawn.`, own);
    }
  }

  // ── tight-line ──
  const rules = [...document.querySelectorAll("body *")].filter((el) => !el.matches("svg *") && seen(el) && !/^inline$/.test(styleOf(el).display)).flatMap((el) => {
    const style = styleOf(el);
    const box = boxOf(el);
    if (box.w < 40) return [];
    const sides = [];
    if (edgeWidth(style, "Top") > 0) sides.push({ el, y0: box.t, y1: box.t + edgeWidth(style, "Top"), l: box.l, r: box.r, layer: layerOf(el) });
    if (edgeWidth(style, "Bottom") > 0) sides.push({ el, y0: box.b - edgeWidth(style, "Bottom"), y1: box.b, l: box.l, r: box.r, layer: layerOf(el) });
    // A row scrolled out of its list draws no line.
    return sides.filter(({ y0, y1, l, r }) => visiblePart({ l, r, t: y0, b: y1 }, el.parentElement ?? el).h > 0);
  });
  const tight = new Set();
  for (const text of texts) for (const { part } of text.visible) {
    if (part.h < 6 || part.w < 12) continue;
    // A list that scrolls passes under the bar around it.
    const scroller = clipsOf(text.el).find((el) => /auto|scroll/.test(styleOf(el).overflowY));
    for (const rule of rules) {
      if (rule.layer !== text.layer || (scroller && (rule.el === scroller || !scroller.contains(rule.el))) || rule.r < part.l + 4 || rule.l > part.r - 4) continue;
      const gap = rule.y0 >= part.b - 1 ? rule.y0 - part.b : part.t >= rule.y1 - 1 ? part.t - rule.y1 : null;
      if (gap === null || gap >= 4) continue;
      const key = `${origin(text.el)}|${origin(rule.el)}`;
      if (tight.has(key)) continue;
      tight.add(key);
      add("tight-line", text.el, `"${text.text.slice(0, 40)}" stands ${round(Math.max(0, gap))} px from the line of ${origin(rule.el)}.`, { l: part.l, r: part.r, t: Math.min(part.t, rule.y0), b: Math.max(part.b, rule.y1) });
    }
  }

  // ── sliver ──
  if (!front) {
    const bands = [...document.querySelectorAll("main, main *, footer, header")].filter((el) => seen(el) && boxOf(el).w >= W - 2 && boxOf(el).h > 48 && rgba(styleOf(el).backgroundColor)[3] > 0.95 && !/fixed|sticky/.test(styleOf(el).position)).map((el) => ({ el, box: boxOf(el), fill: rgba(styleOf(el).backgroundColor) })).sort((a, b) => a.box.t - b.box.t);
    for (let i = 1; i < bands.length; i += 1) {
      const [a, b] = [bands[i - 1], bands[i]];
      const gap = b.box.t - a.box.b;
      if (gap < 1 || gap >= 24 || contrast(a.fill, b.fill) > 1.02) continue;
      // Goods that touch on purpose, a hair of the page between them (`gap` "touching").
      if (a.el.matches(".product-card") && b.el.matches(".product-card")) continue;
      const between = groundOf(b.el.parentElement);
      if (between && contrast(between, a.fill) > 1.02) add("sliver", b.el, `${round(gap)} px of another ground between two bands of one.`, { l: 0, r: W, t: a.box.b, b: b.box.t });
    }
  }

  // ── buried: words that another part of the page covers; an open menu or panel, a bar that stays or a row's own arrow may lie on what passes under it ──
  const stays = (el) => { for (let node = el; node && node !== document.body; node = node.parentElement) if (/fixed|sticky/.test(styleOf(node).position)) return true; return el.closest("header,details[open],[data-part=floating],.menu,.rail-arrow,.gallery-strip-step,[popover],dialog") !== null; };
  for (const text of texts) {
    if (text.el.closest(".sr-only,[inert],.rail-arrow,.gallery-strip-step")) continue;
    for (const { part } of text.visible) {
      const y = (part.t + part.b) / 2;
      // A press area that reaches past its own control hides nothing.
      const drawnAt = (hit, x) => { const { left, right, top, bottom } = hit.getBoundingClientRect(); return x >= left && x <= right && y - scrollY >= top && y - scrollY <= bottom; };
      const over = [0.1, 0.35, 0.65, 0.9].map((at) => part.l + (part.r - part.l) * at).map((x) => [x, onTop(text.el, x, y)]).find(([x, hit]) => hit !== true && hit !== null && text.el.closest("label")?.control !== hit && !stays(hit) && Number(styleOf(hit).opacity) > 0.05 && drawnAt(hit, x))?.[1];
      if (!over) continue;
      add("buried", text.el, `"${text.text.slice(0, 40)}" lies under ${origin(over)}.`, part);
      break;
    }
  }

  // ── small-target ──
  const targetBox = (el) => {
    let box = boxOf(el);
    // A field or a stepper's button fills its frame: the frame's edge is the thumb's too.
    for (let node = el.parentElement, depth = 0; node && depth < 3; node = node.parentElement, depth += 1) {
      const frame = boxOf(node);
      if (frame.h > box.h + 4.5) break;
      if (paints(node)) { box = { ...box, t: frame.t, b: frame.b, h: frame.h }; break; }
    }
    const grow = (other) => { box = { l: Math.min(box.l, other.l), t: Math.min(box.t, other.t), r: Math.max(box.r, other.r), b: Math.max(box.b, other.b) }; box.w = box.r - box.l; box.h = box.b - box.t; };
    if (el.matches("input,select,textarea")) for (const label of el.labels ?? []) if (seen(label) && (label.contains(el) || el.matches("[type=radio],[type=checkbox]"))) grow(boxOf(label));
    for (const pseudo of ["::before", "::after"]) {
      const style = getComputedStyle(el, pseudo);
      if (style.content === "none" || style.position !== "absolute" || style.pointerEvents === "none") continue;
      const [w, h] = [Number.parseFloat(style.width), Number.parseFloat(style.height)];
      const [cx, cy] = [(box.l + box.r) / 2, (box.t + box.b) / 2];
      if (w > box.w || h > box.h) grow({ l: cx - w / 2, r: cx + w / 2, t: cy - h / 2, b: cy + h / 2 });
    }
    return box;
  };
  const targets = touch ? controls.filter((el) => !el.matches(":disabled") && !inlineInText(el) && !el.closest(".skip-link,[data-skip-link]")).map((el) => ({ el, box: targetBox(el), shown: visiblePart(boxOf(el), el) }))
    .filter(({ shown, el }) => (shown.w > 2 && shown.h > 2) || (el.matches("input") && (el.labels ?? []).length > 0)) : [];
  for (const { el, box } of targets) {
    // A small link around a picture whose card is the link too, or a link inside a larger target of the same place.
    const outer = targets.find((other) => other.el !== el && other.box.w >= box.w && other.box.h >= 44 && other.box.l <= box.l + 1 && other.box.r >= box.r - 1 && other.box.t <= box.t + 1 && other.box.b >= box.b - 1 && (other.el.contains(el) || (el.href && other.el.href === el.href)));
    if (outer) continue;
    const text = el.matches("a") && !paints(el) && /[\p{L}\p{N}]/u.test(el.textContent ?? "");
    // The number between a stepper's two buttons is set by them.
    if (el.matches("input") && el.previousElementSibling?.matches("button") && el.nextElementSibling?.matches("button")) continue;
    // 44: what WCAG 2.5.5 and Apple ask for, and the theme's own control (--theme-control).
    const [needW, needH] = text ? [24, 40] : [44, 44];
    if (box.h >= needH - 0.75 && box.w >= needW - 0.75) continue;
    // A plain link needs a thumb's room, not a thumb's box: nothing else to press within 22 px of its middle line.
    if (text && box.h >= 20) {
      const middle = (box.t + box.b) / 2;
      const crowd = targets.some((other) => other.el !== el && !other.el.contains(el) && !el.contains(other.el) && other.box.l < box.r && other.box.r > box.l && (other.box.t < middle ? other.box.b > middle - 20 : other.box.t < middle + 20));
      if (!crowd) continue;
    }
    add("small-target", el, `${Math.round(box.w)} x ${Math.round(box.h)} px${text ? ", with another link right beside it" : ""}.`, box);
  }

  // ── uneven-row, uneven-baseline ──
  const isControlBox = (el) => el.matches(`${CONTROL},label`) && paints(el) && seen(el);
  const soleControl = (el) => {
    let node = el;
    for (let depth = 0; node && depth < 4; depth += 1) {
      if (isControlBox(node)) return node;
      const inside = [...node.children].filter((child) => seen(child) && boxOf(child).w > 1);
      if (inside.length !== 1) return paints(node) && node.querySelector("input,button") && boxOf(node).h < 72 ? node : null;
      node = inside[0];
    }
    return null;
  };
  for (const row of document.querySelectorAll("body *")) {
    const display = styleOf(row).display;
    if (!/flex|grid/.test(display) || !seen(row)) continue;
    const members = [...row.children].filter(seen).map(soleControl).filter(Boolean).map((el) => ({ el, box: boxOf(el) })).filter(({ box }) => box.h >= 24 && box.h <= 76 && box.w > 12);
    for (let i = 1; i < members.length; i += 1) {
      const [a, b] = [members[i - 1], members[i]];
      const { y } = meet(a.box, b.box);
      if (y < 0.5 * Math.min(a.box.h, b.box.h) || meet(a.box, b.box).x > 1) continue;
      const [heights, middles] = [Math.abs(a.box.h - b.box.h), Math.abs((a.box.t + a.box.b) / 2 - (b.box.t + b.box.b) / 2)];
      if (heights > 1 && heights < 24) add("uneven-row", b.el, `"${words(a.el)}" is ${round(a.box.h)} px high and "${words(b.el)}" beside it ${round(b.box.h)}.`, { l: a.box.l, t: Math.min(a.box.t, b.box.t), r: b.box.r, b: Math.max(a.box.b, b.box.b) });
      else if (heights <= 1 && middles > 1.5) add("uneven-row", b.el, `"${words(a.el)}" and "${words(b.el)}" beside it sit ${round(middles)} px apart in height.`, { l: a.box.l, t: Math.min(a.box.t, b.box.t), r: b.box.r, b: Math.max(a.box.b, b.box.b) });
    }
  }
  // The sign before the number, or after it on a right-to-left page.
  const PRICE = /^[^\p{L}]*(?:[৳$€£]\s?[\d,.০-৯٠-٩]+|[\d,.০-৯٠-٩]+\s?[৳$€£])[^\p{L}\p{N}]*$/u;
  for (let i = 1; i < texts.length; i += 1) {
    const [a, b] = [texts[i - 1], texts[i]];
    if (a.lines.length !== 1 || b.lines.length !== 1 || a.layer !== b.layer) continue;
    const [p, q] = [a.lines[0], b.lines[0]];
    const gap = Math.max(p.l - q.r, q.l - p.r);
    if (gap < 0 || gap > 40 || Math.min(p.line.b, q.line.b) - Math.max(p.line.t, q.line.t) < 0.5 * Math.min(a.size, b.size)) continue;
    const prices = PRICE.test(a.text) && PRICE.test(b.text);
    if (!prices && Math.abs(a.size - b.size) > 0.6) continue;
    // Each in a box of its own (a chip, a badge) is its box's matter.
    const boxed = (each, other) => { for (let node = each.el; node && !node.contains(other.el); node = node.parentElement) if (paints(node)) return true; return false; };
    if (boxed(a, b) || boxed(b, a) || a.el.closest("sup,sub") || b.el.closest("sup,sub")) continue;
    const off = Math.abs(p.baseline - q.baseline);
    if (off > 1.5 && off < 9) add("uneven-baseline", b.el, `"${a.text.slice(0, 30)}" and "${b.text.slice(0, 30)}" stand ${round(off)} px apart.`, { l: Math.min(p.l, q.l), t: Math.min(p.t, q.t), r: Math.max(p.r, q.r), b: Math.max(p.b, q.b) });
  }

  // ── uneven-edge ──
  const textSpan = new Map();
  const join = (a, b) => (a && b ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : a ?? b);
  for (const text of texts) for (const { line } of text.visible) textSpan.set(text.el, join(textSpan.get(text.el), [line.l, line.r]));
  const spanCache = new Map();
  /** From where to where the eye sees an element: its box when it draws one, else its words and pictures. */
  const spanOf = (el) => {
    if (spanCache.has(el)) return spanCache.get(el);
    let span;
    if (seen(el)) {
      const box = boxOf(el);
      if ((paints(el) || el.matches("img,video,svg,input,select,textarea")) && box.w > 2) span = [box.l, box.r];
      else {
        span = textSpan.get(el);
        for (const child of el.children) span = join(span, spanOf(child));
      }
    }
    spanCache.set(el, span);
    return span;
  };
  const middleOf = (el) => { const box = boxOf(el); return (box.l + box.r) / 2; };
  for (const stack of document.querySelectorAll("main *, footer *")) {
    const style = styleOf(stack);
    if (!seen(stack) || !(style.display === "block" || style.display === "grid" || (style.display.includes("flex") && style.flexDirection.startsWith("column")))) continue;
    if (style.textAlign === "center" || style.alignItems === "center" || stack.matches("li,ul,ol,td,blockquote,svg")) continue;
    const members = [...stack.children].filter((child) => seen(child) && boxOf(child).h > 6 && !["absolute", "fixed"].includes(styleOf(child).position) && !child.matches("ul,ol,blockquote,hr"));
    if (members.length < 3) continue;
    const stacked = members.every((child, index) => index === 0 || boxOf(child).t >= boxOf(members[index - 1]).b - 1);
    if (!stacked) continue;
    const middle = middleOf(stack);
    const starts = members.flatMap((el) => { const span = spanOf(el); return span ? [{ el, start: rtl ? -span[1] : span[0], centred: Math.abs((span[0] + span[1]) / 2 - middle) < 2 && span[1] - span[0] < boxOf(stack).w - 4 }] : []; });
    const counts = new Map();
    for (const { start } of starts) counts.set(Math.round(start), (counts.get(Math.round(start)) ?? 0) + 1);
    const [mode, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
    if (count < 2) continue;
    for (const { el, start, centred } of starts) {
      // Pictures in the middle of their places, a name under each: the pictures keep the line, a long name may not.
      if (el.querySelector(".cats-list")) continue;
      const off = Math.abs(start - mode);
      if (off < 2 || off > 9 || centred || styleOf(el).textAlign === "center") continue;
      add("uneven-edge", el, `Begins ${round(off)} px ${start > mode ? "inside" : "outside"} the line of the ${count} parts around it.`);
    }
  }

  // ── off-scale, too-many-styles ──
  const probe = document.createElement("span");
  const ROLES = ["banner", "page", "product", "product-long", "section", "price", "group", "reading", "body", "small", "badge", "name", "loud", "logo", "menu", "menu-large", "row", "caption", "tile"].map((role) => `var(--theme-text-${role})`)
    // A button's words, and the name on a tile (product-card.css).
    .concat("var(--theme-button-text)", "min(calc(var(--theme-text-name) * 1.3), var(--theme-card-most))", "min(var(--theme-text-name), var(--theme-card-most))");
  // Inside what opens over the page the same roles have sizes of their own (.sheet, the cart's drawer).
  const scales = new Map();
  const scaleAt = (el) => {
    // Bangla words on another page have their language's sizes (no capitals to be smaller for).
    const inBangla = el.closest('[lang="bn"]') !== null;
    const host = el.closest(".sheet,[data-private]") ?? document.querySelector(".site-root") ?? document.body;
    const known = `${inBangla}${host.className}`;
    if (!scales.has(known)) {
      host.append(probe);
      probe.lang = inBangla ? "bn" : "";
      scales.set(known, ROLES.map((size) => { probe.style.fontSize = size; return Number.parseFloat(getComputedStyle(probe).fontSize); }));
      probe.removeAttribute("lang");
      probe.remove();
    }
    return scales.get(known);
  };
  const scale = scaleAt(document.body);
  (document.querySelector(".site-root") ?? document.body).append(probe);
  // A theme's app may bring one scale of its own (Noor's `--n-*`): its parts keep to that one or the store's.
  const own = document.querySelector(".noor-s,.noor-header-shell,.noor-footer");
  if (own) { own.append(probe); for (const size of ["12", "14", "16", "20", "28", "28-40", "40-64"]) { probe.style.fontSize = `var(--n-${size})`; scale.push(Number.parseFloat(getComputedStyle(probe).fontSize)); } (document.querySelector(".site-root") ?? document.body).append(probe); }
  probe.style.color = "var(--primary)";
  const primary = rgba(getComputedStyle(probe).color);
  probe.remove();
  for (const text of texts) {
    if (text.el.closest("[data-buyer-ui],[data-sx-app-block]") || text.text.length < 2) continue;
    // The shop's name across the footer is as large as the page is wide.
    if (text.el.closest(".ft-name")) continue;
    // (A theme that dresses the buyer's own pages gives their parts sizes of its own: checked where it is saved, private-tokens.ts.)
    if (root.hasAttribute("data-private-tokens") && text.el.closest("[data-private]")) continue;
    if (![...scale, ...scaleAt(text.el)].some((size) => Math.abs(size - text.size) < 0.75)) add("off-scale", text.el, `${round(text.size)} px; the theme's sizes are ${[...new Set(scale.map(round))].sort((a, b) => a - b).join(", ")}.`, text.visible[0].part);
  }
  const screen = texts.filter((text) => text.visible.some(({ part }) => part.t >= scrollY && part.b <= scrollY + H && onTop(text.el, (part.l + part.r) / 2, (part.t + part.b) / 2) === true));
  const tally = (key, among = screen) => { const map = new Map(); for (const text of among) map.set(key(text), (map.get(key(text)) ?? 0) + text.text.length); return map; };
  const sizes = tally((text) => Math.round(text.size));
  // The shop's name in letters is its logo, not a voice of the page.
  const weights = tally((text) => text.weight, screen.filter((text) => !text.el.closest(".shop-name")));
  // Two sizes a pixel apart are one to the eye.
  const apart = [...sizes.keys()].sort((a, b) => a - b).filter((size, at, all) => at === 0 || size - all[at - 1] > 1).length;
  if (apart > 7) add("too-many-styles", screen[0].el, `${sizes.size} text sizes on one screen: ${[...sizes.keys()].sort((a, b) => a - b).join(", ")} px.`, { l: 0, t: scrollY, r: W, b: scrollY + H });
  if (weights.size > 4) add("too-many-styles", screen[0].el, `${weights.size} text weights on one screen: ${[...weights.keys()].sort().join(", ")}.`, { l: 0, t: scrollY, r: W, b: scrollY + H });

  // ── two-next-steps ──
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 24;
  const filled = controls.filter((el) => el.matches("a,button,input[type=submit],[role=button]") && !el.matches(":disabled")).filter((el) => {
    const box = visiblePart(boxOf(el), el);
    const fill = rgba(styleOf(el).backgroundColor);
    return fill[3] > 0.9 && near(fill, primary) && box.h >= 36 && box.w >= 72 && /\p{L}/u.test(el.textContent ?? "")
      && box.t >= scrollY && box.b <= scrollY + H && onTop(el, (box.l + box.r) / 2, (box.t + box.b) / 2) === true
      && !el.closest("nav,[role=tablist],[role=radiogroup],[aria-label*=agination],[data-buy-part=options]") && !el.matches("[role=radio],[aria-pressed],[aria-current]");
  });
  // The same button on every card of a list is one step.
  const steps = filled.filter((el) => {
    // A banner that is a link as a whole: its ground is the photo's, its button the step.
    if (el.matches(".bnr-slide")) return false;
    const card = el.closest("li,article,[data-product-card],.product-card,.noor-card");
    return !card || [...(card.parentElement?.children ?? [])].filter((other) => other.tagName === card.tagName).length < 2;
  });
  // The header's button beside the page's own is one too many only when it says the same.
  const said = (el) => words(el).toLocaleLowerCase();
  steps.splice(0, steps.length, ...steps.filter((el) => !el.closest("header") || steps.some((other) => other !== el && said(other) === said(el))));
  if (steps.length > 1) add("two-next-steps", steps[1], `"${steps.map(words).join('", "')}" are all filled on one screen.`, visiblePart(boxOf(steps[1]), steps[1]));

  // ── next-step-hidden ──
  // A bar at the bottom edge with the filled button is that step, wherever the page's own stands.
  const bar = filled.find((el) => { for (let node = el; node && node !== document.body; node = node.parentElement) if (/fixed|sticky/.test(styleOf(node).position)) return boxOf(node).b - scrollY > H * 0.8; return false; });
  if (page === "product" && touch && state === "top" && scrollY < 2) {
    // (On the button it may be as small as the button's own words.)
    const price = texts.find((text) => (text.size >= 14 || (text.size >= 12 && text.el.closest(".button-main"))) && /[৳$€£]\s?[\d,০-৯٠-٩]|[\d,০-৯٠-٩]\s?[৳$€£]/.test(text.text) && text.visible.some(({ part }) => part.b <= H && onTop(text.el, (part.l + part.r) / 2, (part.t + part.b) / 2) === true));
    const buy = bar ?? controls.find((el) => el.closest("[data-buy-part=actions],[data-sx-buy=ctas],[data-sticky-buy],[data-product-buy-form]") && el.matches("button,a") && boxOf(el).w > 90 && /\p{L}/u.test(el.textContent ?? "") && boxOf(el).b <= H + 1 && onTop(el, middleOf(el), (boxOf(el).t + boxOf(el).b) / 2) === true && !el.closest("[data-buy-part=options],fieldset"));
    // Sold out, or a store that does not deliver yet: there is no step to show.
    const sells = document.querySelector(":is([data-buy-part=actions],[data-sx-buy=ctas],[data-product-buy-form]) :is(button:not(:disabled,[aria-disabled=true]),a)");
    // A merchant who turned the phone's buy bar off chose the buttons' own place, under the photo: the price is still there.
    const kept = document.querySelector("[data-buy-row]")?.getAttribute("data-bar");
    if (sells && (!price || (!buy && (kept ? /both|phone/.test(kept) : buyBar)))) add("next-step-hidden", document.querySelector("main") ?? document.body, `The first ${W} x ${H} px screen shows ${price ? "the price but no button to buy" : buy ? "the button to buy but no price" : "neither the price nor a button to buy"}.`, { l: 0, t: 0, r: W, b: H });
  }

  if ((page === "home" || page === "landing") && touch && state === "top" && scrollY < 2) {
    // An opening with a photo and a button: the button is why it is there. A product card's button is the card's, not the opening's.
    const opening = [...document.querySelectorAll("main section, main [data-section-id]")].find((el) => seen(el) && boxOf(el).h > 80);
    const photo = opening && [...opening.querySelectorAll("img,video")].some((el) => seen(el) && boxOf(el).w > W * 0.7 && boxOf(el).h > 150);
    const button = photo && controls.find((el) => opening.contains(el) && !el.closest(".product-card,.noor-card") && el.matches("a,button") && paints(el) && boxOf(el).h >= 36 && boxOf(el).h < 80 && /\p{L}/u.test(el.textContent ?? ""));
    if (button && !bar && boxOf(button).b > H + 1) add("next-step-hidden", button, `The opening's button "${words(button)}" ends ${Math.round(boxOf(button).b - H)} px below the first ${W} x ${H} px screen.`);
  }

  // ── corners ──
  // A corner shrinks only when it and its neighbour do not both fit the side they share (a strip rounded at its top alone keeps them).
  const cornerOf = (el) => {
    const style = styleOf(el);
    const box = boxOf(el);
    const radius = (name) => Number.parseFloat(style[`border${name}Radius`]) || 0;
    const [value, beside, below] = rtl ? [radius("TopRight"), radius("TopLeft"), radius("BottomRight")] : [radius("TopLeft"), radius("TopRight"), radius("BottomLeft")];
    return value * Math.min(1, box.w / (value + beside || 1), box.h / (value + below || 1));
  };
  for (const outer of document.querySelectorAll("body *")) {
    if (outer.matches("svg *,html,body") || !paints(outer) || !seen(outer)) continue;
    const box = boxOf(outer);
    const radius = cornerOf(outer);
    if (radius < 4 || box.w < 40 || box.h < 24 || radius >= Math.min(box.w, box.h) / 2 - 1) continue;
    const queue = [...outer.children].map((child) => [child, 1]);
    while (queue.length) {
      const [inner, depth] = queue.shift();
      if (!seen(inner)) continue;
      const own = boxOf(inner);
      const [dx, dy] = [rtl ? box.r - own.r : own.l - box.l, own.t - box.t];
      if ((paints(inner) || inner.matches("img,video")) && own.w > 16 && own.h > 16 && dx >= -1 && dy >= -1 && Math.max(dx, dy) < radius) {
        const inside = cornerOf(inner);
        const pad = Math.max(dx, dy, 0);
        const cut = clipsOf(inner).includes(outer);
        const pokes = !cut && Math.SQRT2 * (radius - pad) - radius > (Math.SQRT2 - 1) * inside + 1;
        const same = rgba(styleOf(inner).backgroundColor);
        if (pokes) add("corners", inner, `A ${round(inside)} px corner pokes out of the ${round(radius)} px corner around it.`);
        else if (inside > radius + 2 && pad < 8 && !(inside >= Math.min(own.w, own.h) / 2 - 1) && same) add("corners", inner, `A ${round(inside)} px corner sits ${round(pad)} px inside a ${round(radius)} px one: the inner corner must be the smaller.`);
        break;
      }
      if (depth < 3) queue.push(...[...inner.children].map((child) => [child, depth + 1]));
    }
  }

  // ── hole: a tall empty band between two parts of the page ──
  if (state !== "loading" && !front) {
    const main = document.querySelector("main") ?? document.body;
    // A bar at the screen's edge is not a part of the page's own order.
    const docked = (el) => { for (let node = el; node && node !== main; node = node.parentElement) if (styleOf(node).position === "fixed") return true; return false; };
    const spans = [
      ...texts.filter((text) => main.contains(text.el) && !docked(text.el)).flatMap((text) => text.visible.map(({ part }) => [part.t, part.b])),
      ...[...main.querySelectorAll("*")].filter((el) => seen(el) && !docked(el) && (paints(el) || el.matches("img,video,svg,iframe,input,[data-letter]")) && boxOf(el).w > 8 && boxOf(el).h > 1 && boxOf(el).h < (el.matches("img,video,iframe,.photo-table") ? Infinity : 480)).map((el) => { const part = visiblePart(boxOf(el), el); return [part.t, part.b]; }),
    ].filter(([t, b]) => b > t).sort((a, b) => a[0] - b[0]);
    let end = spans[0]?.[1] ?? 0;
    const limit = W < 768 ? 140 : 200;
    // Room that is filled in time: beside a column that follows the scroll, under the shorter of slides that share a height.
    const filled = [...main.querySelectorAll("*")].flatMap((el) => {
      if (!seen(el)) return [];
      const style = styleOf(el);
      if (style.position === "sticky" && el.parentElement && boxOf(el).w < W * 0.8) return [boxOf(el.parentElement)];
      // A bar kept at the screen's edge has left its own place, which is empty only while it is away.
      if (style.position === "sticky") {
        const was = el.style.position;
        el.style.position = "static";
        const r = el.getBoundingClientRect();
        el.style.position = was;
        return [{ l: r.left + scrollX, t: r.top + scrollY, r: r.right + scrollX, b: r.bottom + scrollY }];
      }
      return style.overflowX !== "visible" && el.scrollWidth > el.clientWidth + 20 && el.childElementCount > 1 || el.matches("[aria-roledescription=carousel],[data-carousel-type]") ? [boxOf(el)] : [];
    });
    for (const [t, b] of spans) {
      // Only what no such room covers is empty.
      const from = Math.max(end, ...filled.filter((box) => box.t <= end + 48).map((box) => Math.min(box.b, t)));
      if (t - from > limit) add("hole", main, `${Math.round(t - from)} px of nothing.`, { l: 0, t: from, r: W, b: t });
      end = Math.max(end, b);
    }
    // Beside something: the largest rectangle of this screen with nothing in it, between the outermost things on it. From
    // a third of a computer's width, half its height and three tenths of all of it, half a page is left empty. The last row of a list may be short.
    if (W >= 1000 && state !== "scriptless") {
      const S = 16;
      const [cols, rows] = [Math.floor(W / S), Math.floor(H / S)];
      const taken = new Uint8Array(cols * rows);
      const take = (l, t, r, b) => { for (let y = Math.max(0, Math.floor(t / S)); y < Math.min(rows, Math.ceil(b / S)); y += 1) taken.fill(1, y * cols + Math.max(0, Math.floor(l / S)), y * cols + Math.max(0, Math.min(cols, Math.ceil(r / S)))); };
      for (const text of texts) for (const { part } of text.visible) take(part.l, part.t - scrollY, part.r, part.b - scrollY);
      for (const el of document.querySelectorAll("body *")) {
        if (el.matches("svg *") || !seen(el)) continue;
        const box = boxOf(el);
        if (box.w > 1 && box.h > 1 && (el.matches("img,video,svg,iframe,input,select,textarea,button") || (paints(el) && (el.matches(".photo-table") || box.w * box.h < W * H * 0.75)))) take(box.l, box.t - scrollY, box.r, box.b - scrollY);
      }
      for (const list of main.querySelectorAll(".product-grid,.cats-list,.product-row-track,.posts-list,[data-h-rail]")) {
        const things = [...list.children].filter(seen);
        // (Rows of one thing each fill their list, unless there are only one or two.)
        if (list.matches("[data-stands=rows]") && things.length > 2) continue;
        const last = things.at(-1);
        // Where they fill not even one row, there is nothing more to show under them either.
        const under = last && boxOf(things[0]).t > boxOf(last).t - 4 ? Math.max(boxOf(last).b, scrollY + H) : last && boxOf(last).b;
        const reads = styleOf(list).direction;
        const ends = reads === "rtl" ? boxOf(last ?? list).l > boxOf(list).l + 20 : boxOf(last ?? list).r < boxOf(list).r - 20;
        if (last && (ends || under > boxOf(last).b)) take(...(reads === "rtl" ? [under > boxOf(last).b ? 0 : boxOf(list).l, boxOf(last).t - scrollY, boxOf(last).l] : [boxOf(last).r, boxOf(last).t - scrollY, under > boxOf(last).b ? W : boxOf(list).r]), under - scrollY);
      }
      // The form of a cart ends before a long list beside it: in the way to the money nothing follows the scrolling.
      for (const grid of main.querySelectorAll("[data-cart-grid]")) if (seen(grid)) take(boxOf(grid).l, boxOf(grid).t - scrollY, boxOf(grid).r, boxOf(grid).b - scrollY);
      // A column that stays in sight beside the photos may be short: it goes with them.
      for (const column of main.querySelectorAll("[data-sticky-column]")) if (seen(column) && styleOf(column).position === "sticky") take(boxOf(column).l, 0, boxOf(column).r, H);
      // A list's row is one thing from its photo to its price.
      for (const row of main.querySelectorAll("[data-stands=rows] > *")) if (seen(row)) take(boxOf(row).l, boxOf(row).t - scrollY, boxOf(row).r, boxOf(row).b - scrollY);
      // One column in the middle of the page (a payment, a text) leaves its two sides free on purpose.
      const sides = main.getBoundingClientRect();
      const used = [...taken.keys()].filter((at) => taken[at]);
      const [first, final] = [Math.min(...used.map((at) => at % cols)), Math.max(...used.map((at) => at % cols))];
      const foot = Math.min(rows, Math.max(Math.floor((boxOf(main).b - scrollY) / S), 0));
      const high = new Uint16Array(cols);
      let best = { area: 0 };
      for (let y = 0; y < foot; y += 1) {
        for (let x = first; x <= final; x += 1) high[x] = taken[y * cols + x] ? 0 : high[x] + 1;
        for (let x = first; x <= final; x += 1) for (let from = x, low = high[x]; from >= first && low > 0; from -= 1) {
          low = Math.min(low, high[from]);
          if ((x - from + 1) * low > best.area) best = { area: (x - from + 1) * low, l: from, r: x + 1, t: y - low + 1, b: y + 1 };
        }
      }
      // The same room at the other side, over the same height: the page stands in the middle.
      const [low, highest] = [best.t, best.b];
      let [least, most] = [cols, -1];
      for (let y = low; best.area && y < highest; y += 1) for (let x = first; x <= final; x += 1) if (taken[y * cols + x]) { least = Math.min(least, x); most = Math.max(most, x); }
      const centred = most >= 0 && (best.r <= least || best.l > most) && least * S - sides.left > 3 * S && Math.abs((least * S - sides.left) - (sides.right - (most + 1) * S)) < 3 * S;
      // A search that finds one or two things has no more to show beside them.
      const few = document.querySelector('main .product-grid-frame:is([data-few="1"], [data-few="2"])');
      if (best.area && !few && !centred && (best.r - best.l) * S >= W * 0.34 && (best.b - best.t) * S >= H * 0.5 && best.area * S * S >= W * H * 0.3) add("hole", main, `${(best.r - best.l) * S} x ${(best.b - best.t) * S} px of this screen hold nothing, beside what does.`, { l: best.l * S, t: best.t * S + scrollY, r: best.r * S, b: best.b * S + scrollY });
    }
  }

  // ── adrift: a sheet as wide as the phone stands on the screen's foot ──
  if (front && W < 768) {
    const { left, right, top, bottom, height } = front.getBoundingClientRect();
    if (right - left >= W - 2 && height > H * 0.4 && bottom < H - 2) add("adrift", front, `It ends ${Math.round(H - bottom)} px above the foot of the screen.`, { l: left, r: right, t: top + scrollY, b: bottom + scrollY });
  }

  // ── on-the-thing: words lie on a product shown whole on white; a mark with a ground of its own may ──
  for (const image of document.querySelectorAll("img")) {
    if (!seen(image) || styleOf(image).objectFit !== "contain" || !image.naturalWidth || !/#(?:white|clear)/.test(`${image.src} ${image.currentSrc} ${image.getAttribute("srcset") ?? ""} ${image.closest("[data-pale]") ? "#white" : ""}`)) continue;
    const box = boxOf(image);
    if (box.w < 80 || box.h < 80) continue;
    const scale = Math.min(box.w / image.naturalWidth, box.h / image.naturalHeight);
    const [w, h] = [image.naturalWidth * scale, image.naturalHeight * scale];
    const place = (at, room) => (/%$/.test(at) ? (Number.parseFloat(at) / 100) * room : Number.parseFloat(at) || 0);
    const [px, py] = styleOf(image).objectPosition.split(" ");
    // The thing itself: a tenth of its photo is the white around it.
    const l = box.l + place(px, box.w - w) + w * 0.1, t = box.t + place(py, box.h - h) + h * 0.1;
    const thing = { l, t, r: l + w * 0.8, b: t + h * 0.8 };
    for (const text of texts) {
      if (text.layer !== layerOf(image) || text.el.contains(image)) continue;
      let ground = false;
      for (let node = text.el; node && !node.contains(image); node = node.parentElement) if (rgba(styleOf(node).backgroundColor)[3] > 0.6) ground = true;
      const on = ground ? null : text.visible.find((line) => Math.min(line.r, thing.r) - Math.max(line.l, thing.l) > 8 && Math.min(line.b, thing.b) - Math.max(line.t, thing.t) > 3);
      if (on) { add("on-the-thing", text.el, `"${text.text.slice(0, 60)}" lies on the photo of a product.`, on.part); break; }
    }
  }

  // ── sticks-out: a part of a grid is wider than the grid, and nothing scrolls there ──
  for (const grid of document.querySelectorAll("main *")) {
    const style = styleOf(grid);
    if (!/^(inline-)?grid$/.test(style.display) || !/visible/.test(style.overflowX) || !seen(grid)) continue;
    const box = boxOf(grid);
    const [left, right] = [box.l + Number.parseFloat(style.paddingLeft) + edgeWidth(style, "Left"), box.r - Number.parseFloat(style.paddingRight) - edgeWidth(style, "Right")];
    for (const part of grid.children) {
      const own = styleOf(part);
      if (/absolute|fixed/.test(own.position) || own.display === "contents" || own.transform !== "none" || Number.parseFloat(own.marginLeft) < 0 || Number.parseFloat(own.marginRight) < 0 || !seen(part)) continue;
      const it = boxOf(part);
      if (it.w < 24 || it.h < 24 || !(paints(part) || /clip|hidden/.test(own.overflowX))) continue;
      const out = Math.max(it.r - right, left - it.l);
      if (out > 2) { add("sticks-out", part, `It is ${round(out)} px wider than the row it stands in.`, it); break; }
    }
  }

  // ── run-together: the words of two things to press read as one line of words ──
  const pressed = texts.filter(({ el, visible }) => visible.length > 0 && el.closest("a[href],button")).map((text) => ({ text, of: text.el.closest("a[href],button") }));
  for (const a of pressed) for (const b of pressed) {
    if (a.of === b.of || a.text.layer !== b.text.layer || paints(a.of) || paints(b.of)) continue;
    for (const line of a.text.visible) {
      const next = b.text.visible.find((other) => Math.abs(other.baseline - line.baseline) < 3 && other.l >= line.r - 1 && other.l - line.r < Math.max(5, a.text.size * 0.36));
      if (!next || !(inOpenLayer(a.of) && inOpenLayer(b.of))) continue;
      add("run-together", a.text.el, `"${a.text.text.slice(-24)}" and "${b.text.text.slice(0, 24)}" stand ${round(next.l - line.r)} px apart.`, { ...line.part, r: next.r });
      break;
    }
  }

  // ── whose: goods without boxes stand nearer to their own photo than to the next row's ──
  for (const grid of document.querySelectorAll('main .product-grid:not([data-stands="rows"])')) {
    if (!seen(grid)) continue;
    const cards = [...grid.children].filter((card) => card.matches(".product-card") && seen(card));
    for (const card of cards) {
      if (paints(card)) break;
      const box = boxOf(card);
      const below = cards.find((other) => Math.abs(boxOf(other).l - box.l) < 2 && boxOf(other).t >= box.b - 1);
      const inside = texts.filter(({ el }) => card.contains(el)).flatMap(({ el, visible }) => { const mark = el.closest("a,button"); return [...visible.map(({ b }) => b), ...(mark && card.contains(mark) && mark !== card && paints(mark) ? [boxOf(mark).b] : [])]; });
      if (!below || inside.length === 0) continue;
      const room = boxOf(below).t - Math.max(...inside);
      if (room < 16) { add("whose", card, `Its last words or button end ${round(room)} px above the next row's photo.`, { l: box.l, r: box.r, t: Math.max(...inside) - 8, b: boxOf(below).t + 8 }); break; }
    }
  }

  // ── no-air: the page's last row stands on a footer with a ground of its own ──
  const footer = [...document.querySelectorAll("footer")].filter((el) => seen(el) && !el.closest("main")).at(-1);
  const last = document.querySelector("main");
  if (footer && last && !front) {
    const top = boxOf(footer).t;
    const over = String(groundOf(last)), under = String(groundOf(footer));
    let low = -Infinity, lowest = null;
    for (const el of last.querySelectorAll("*")) {
      if (!seen(el) || (() => { for (let node = el; node && node !== last; node = node.parentElement) if (/fixed|sticky/.test(styleOf(node).position)) return true; return false; })()) continue;
      // What of it shows: a folded text goes on under its fold.
      const whole = boxOf(el), box = visiblePart(whole, el);
      if (box.w < 2 || box.h < 2 || whole.w >= W - 2) continue;
      if ((paints(el) || el.matches("img,video,svg") || [...el.childNodes].some((node) => node.nodeType === 3 && /\S/.test(node.data))) && box.b > low) { low = box.b; lowest = el; }
    }
    const band = [...last.querySelectorAll("*")].some((el) => seen(el) && boxOf(el).w >= W - 2 && Math.abs(boxOf(el).b - top) < 3 && rgba(styleOf(el).backgroundColor)[3] > 0.05 && String(groundOf(el)) !== over);
    if (lowest && !band && over !== under && top - low < 16) add("no-air", lowest, `It ends ${round(top - low)} px above the footer.`, { ...boxOf(lowest), b: top + 8 });
  }

  // ── cut-photo ──
  // A thing on white is shown whole in a page's head, whatever the theme does with its cards.
  for (const image of document.querySelectorAll(".lst-head img, [data-banner] img")) {
    // (Filled because the merchant said so, a thing on white is cut as he asked.)
    if (!seen(image) || styleOf(image).objectFit !== "cover" || !image.naturalWidth || !image.closest("[data-pale]") || image.closest("[data-filled]")) continue;
    const box = boxOf(image);
    const [is, own] = [box.w / box.h, image.naturalWidth / image.naturalHeight];
    if (own < 1.6 && Math.min(is, own) / Math.max(is, own) < 0.85) add("cut-photo", image, `Shows ${Math.round((100 * Math.min(is, own)) / Math.max(is, own))}% of a thing photographed on white.`);
  }
  const whole = getComputedStyle(root).getPropertyValue("--theme-image-fit").trim() === "contain";
  for (const image of whole ? document.querySelectorAll("main img") : []) {
    if (!seen(image) || styleOf(image).objectFit !== "cover" || !image.naturalWidth || !/\/(?:product|tall|flat)-/.test(image.currentSrc)) continue;
    const box = boxOf(image);
    // A thumbnail or a tile may be cut to its square; the photo a buyer judges the product by may not.
    if (box.w < Math.min(W * 0.55, 320) || image.closest("li,article,[data-product-card]")) continue;
    const shown = Math.min(box.w / box.h, image.naturalWidth / image.naturalHeight) / Math.max(box.w / box.h, image.naturalWidth / image.naturalHeight);
    if (shown < 0.92) add("cut-photo", image, `Shows ${Math.round(shown * 100)}% of the photo.`);
  }

  // ── stretched-photo ──
  for (const image of document.querySelectorAll("img")) {
    if (!seen(image) || !image.naturalWidth || !/^(?:fill)$/.test(styleOf(image).objectFit)) continue;
    const box = boxOf(image);
    const off = (box.w / box.h) / (image.naturalWidth / image.naturalHeight);
    if (box.w > 24 && (off > 1.03 || off < 0.97)) add("stretched-photo", image, `Drawn ${Math.round(box.w)} x ${Math.round(box.h)}, made ${image.naturalWidth} x ${image.naturalHeight}.`);
  }

  // ── paper: what is printed is read, never pressed, and says what it is ──
  if (state === "print") {
    for (const el of controls) if (el.matches("button,input,select,textarea,[role=button]") || paints(el)) add("paper", el, `"${words(el)}" is printed: nobody can press it on paper.`);
    if (![...document.querySelectorAll("h1")].some(seen)) add("paper", document.querySelector("main") ?? document.body, "Nothing on the paper says what it is: the page's heading is not printed.", { l: 0, t: 0, r: W, b: Math.min(H, 240) });
  }

  // ── For the pixels: what is on this screen ──
  // (Not half under a bar, or in its shadow: the scroll brings those words whole.)
  const bars = scrollY > 0 ? [...document.querySelectorAll("body *")].filter((el) => /sticky|fixed/.test(styleOf(el).position) && seen(el) && boxOf(el).w > W * 0.5 && boxOf(el).h < H * 0.5).map(boxOf) : [];
  const underBar = (box) => bars.some((bar) => box.t < bar.b + 8 && box.b > bar.t - 8 && !(box.t >= bar.t && box.b <= bar.b) && box.l < bar.r && box.r > bar.l);
  const onScreen = (box) => box.t >= scrollY && box.b <= scrollY + H && box.l >= 0 && box.r <= W && !underBar(box);
  const toView = (box) => ({ x: box.l - scrollX, y: box.t - scrollY, w: box.r - box.l, h: box.b - box.t });
  const disabled = (el) => Boolean(el.closest(":disabled,[aria-disabled=true],[data-disabled],[data-words-bare]"));
  const opacityOf = (el) => { let value = 1; for (let node = el; node; node = node.parentElement) value *= Number(styleOf(node).opacity); return value; };
  const report = (el) => ({ at: origin(el), what: words(el) });
  // What scrolls fades out at a bar's edge or its own box's: words there are on their way, and the scroll brings them whole.
  const fades = [...document.querySelectorAll("body *")].flatMap((el) => {
    const bar = /sticky|fixed/.test(styleOf(el).position);
    const scroller = [...(el.parentElement?.children ?? [])].some((other) => other !== el && /auto|scroll/.test(styleOf(other).overflowY) && other.scrollHeight > other.clientHeight + 1);
    return [bar && "::before", bar && "::after", scroller && null].filter((pseudo) => pseudo !== false).flatMap((pseudo) => {
      const style = pseudo ? getComputedStyle(el, pseudo) : styleOf(el);
      if (style.position !== "absolute" || style.pointerEvents !== "none" || !/linear-gradient\(.*(?:transparent|, 0\)|\/ 0\))/.test(style.backgroundImage) || Number(style.opacity) < 0.5) return [];
      const height = Number.parseFloat(style.height);
      if (!(height <= 40)) return [];
      const [box, bottom] = [boxOf(el), Number.parseFloat(style.bottom)];
      return [pseudo ? { l: box.l, r: box.r, t: box.b - bottom - height, b: box.b - bottom } : box];
    });
  });
  const fading = (part) => fades.some((fade) => part.l < fade.r && part.r > fade.l && part.t < fade.b && part.b > fade.t);
  const sampleTexts = texts.filter((text) => !disabled(text.el) && text.visible.length > 0).flatMap((text) => {
    const part = text.visible.find((line) => onScreen(line.part) && !fading(line.part) && [line.part.l + 1, (line.part.l + line.part.r) / 2, line.part.r - 1].every((x) => onTop(text.el, x, (line.part.t + line.part.b) / 2) === true)
      // Half under a bar that stays, it is on its way past, not read there.
      && [line.part.t + 1, line.part.b - 1].every((y) => onTop(text.el, (line.part.l + line.part.r) / 2, y) === true))?.part;
    if (!part) return [];
    const color = rgba(text.style.color);
    return [{ ...report(text.el), what: text.text.slice(0, 48), rect: toView(part), color: [...color.slice(0, 3), color[3] * opacityOf(text.el)], need: text.size >= 24 || (text.size >= 18.6 && text.weight >= 700) || !/[\p{L}\p{N}]/u.test(text.text) ? 3 : 4.5 }];
  }).slice(0, 400);
  const icons = controls.filter((el) => !disabled(el) && !/[\p{L}\p{N}]/u.test([...el.childNodes].map((node) => (node.nodeType === 3 ? node.data : node.nodeType === 1 && seen(node) ? node.textContent : "")).join(""))).flatMap((el) => {
    const svg = [...el.querySelectorAll("svg")].find(seen);
    // A sign on a disc of its own brings its ground along.
    if (!svg || rgba(styleOf(svg).backgroundColor)[3] > 0.5) return [];
    const box = visiblePart(boxOf(svg), svg);
    if (box.w < 6 || !onScreen(box) || [box.t + 1, (box.t + box.b) / 2, box.b - 1].some((y) => onTop(el, (box.l + box.r) / 2, y) !== true)) return [];
    const shape = [...svg.querySelectorAll("path,line,polyline,circle,rect,polygon")].map(styleOf).find((style) => style.stroke !== "none" || style.fill !== "none");
    if (!shape) return [];
    const color = rgba(shape.stroke !== "none" ? shape.stroke : shape.fill);
    return [{ ...report(el), rect: toView(box), color: [...color.slice(0, 3), color[3] * opacityOf(svg)], need: 3 }];
  });
  // An empty field is found by its edge alone; one that shows its value, its arrow or its lens is not.
  const fields = [...document.querySelectorAll("input:is([type=text],[type=email],[type=tel],[type=password],[type=number],:not([type])),textarea")].filter((el) => seen(el) && !disabled(el) && !el.value && !el.closest("search,[role=search],[role=combobox]")).flatMap((el) => {
    // The edge may be its wrapper's (a search field with its button).
    let shell = el;
    for (let node = el, depth = 0; node && depth < 3; node = node.parentElement, depth += 1) if (boxOf(node).h < boxOf(el).h + 24 && ["Top", "Bottom"].some((side) => edgeWidth(styleOf(node), side) > 0)) { shell = node; break; }
    const box = visiblePart(boxOf(shell), shell);
    if (box.w < 10 || box.h < 10 || !onScreen(box) || onTop(shell, box.l + 3, (box.t + box.b) / 2) !== true) return [];
    const style = styleOf(shell);
    const ground = groundOf(shell.parentElement);
    if (!ground) return [];
    const edge = edgeWidth(style, "Bottom") > 0 ? contrast(over(rgba(style.borderBottomColor), ground), ground) : 0;
    const fill = contrast(over(rgba(style.backgroundColor), ground), ground);
    return Math.max(edge, fill) < 2.95 ? [{ ...report(el), box: { x: box.l, y: box.t, w: box.w, h: box.h }, ratio: Math.round(Math.max(edge, fill) * 100) / 100 }] : [];
  });
  for (const field of fields) findings.push({ rule: "contrast", at: field.at, what: field.what, message: `The field's edge is ${field.ratio}:1 against the page (needs 3:1).`, box: field.box });
  return { findings, texts: sampleTexts, icons, dpr: devicePixelRatio, height: root.scrollHeight };
}

/**
 * The keyboard's way through the page: every control in turn (at most 60,
 * evenly spread) takes focus, comes on screen clear of every sticky bar, and
 * shows a ring that is whole and visible. Then every link to a place on the
 * page brings that place on screen, not under a bar.
 */
export async function measureFocus({ limit = 60 }) {
  const findings = [];
  const frame = () => new Promise((done) => requestAnimationFrame(() => done()));
  const words = (el) => (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 48);
  const origin = (el) => {
    for (let node = el, depth = 0; node && node !== document.body && depth < 6; depth += 1, node = node.parentElement) {
      const file = node.getAttribute("data-astro-source-file");
      if (file) return `${file.replace(/^.*?(apps|packages|plugins)\//, "$1/")}:${(node.getAttribute("data-astro-source-loc") ?? "").split(":")[0]}`;
      const own = [...node.classList].find((name) => /^(?:noor|pc|cart|order|checkout|account|catalog|product|filter|mobile|footer|header|buy|sx)-/.test(name));
      if (own) return `.${own}`;
    }
    return el.tagName.toLowerCase();
  };
  const canvas = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  const rgba = (color) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = "#000"; canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
  const luminance = (c) => { const [x, y, z] = c.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * x + 0.7152 * y + 0.0722 * z; };
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const ground = (el) => {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.backgroundImage !== "none") return null;
      const fill = rgba(style.backgroundColor);
      if (fill[3] > 0) layers.push(fill);
      if (fill[3] >= 0.99) break;
    }
    let value = [255, 255, 255];
    for (const layer of layers.reverse()) value = layer.slice(0, 3).map((channel, index) => channel * layer[3] + value[index] * (1 - layer[3]));
    return value;
  };
  const add = (rule, el, message) => { const r = el.getBoundingClientRect(); findings.push({ rule, at: origin(el), what: words(el), message, box: { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height } }); };
  const open = [...document.querySelectorAll("dialog[open],[role=dialog][aria-modal=true],[popover]:popover-open")].findLast((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !el.closest("[aria-hidden=true],[inert]"));
  const all = [...(open ?? document).querySelectorAll("a[href],button:not(:disabled),input:not([type=hidden],:disabled),select:not(:disabled),textarea,summary")]
    .filter((el) => el.tabIndex >= 0 && !el.closest("[inert],[aria-hidden=true]") && el.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: false }));
  const step = Math.max(1, all.length / limit);
  const chosen = Array.from({ length: Math.min(limit, all.length) }, (_, index) => all[Math.floor(index * step)]);
  for (const el of chosen) {
    el.focus();
    await frame();
    if (document.activeElement !== el) continue;
    // A column that follows the page answers the scroll a frame later, and the focus one after that.
    if (el.closest("[data-sticky-column]")) { await frame(); await frame(); await frame(); }
    const face = el.matches("input[type=radio],input[type=checkbox]") ? el.labels?.[0] ?? el : el.matches(".product-card-link") ? el.closest(".product-card") ?? el : el;
    const box = face.getBoundingClientRect();
    if (box.width < 6 || box.height < 6) continue;
    const [x, y] = [box.left + box.width / 2, box.top + Math.min(box.height / 2, 60)];
    // A photo as high as most of the window has its middle in sight: that a bar lies over its top edge hides nothing one goes there for.
    const middle = document.elementFromPoint(x, box.top + box.height / 2);
    if (box.height > innerHeight / 2 && middle && face.contains(middle)) continue;
    const hit = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? document.elementFromPoint(x, y) : undefined;
    if (hit === undefined) {
      // A rail may still be sliding to it.
      await new Promise((done) => setTimeout(done, 450));
      const now = face.getBoundingClientRect();
      if (now.right < 8 || now.left > innerWidth - 8 || now.bottom < 8 || now.top > innerHeight - 8) add("covered", el, "Takes the keyboard's focus outside the screen.");
    }
    else if (hit && !face.contains(hit) && !hit.contains(face) && !hit.closest("label")?.contains(el)) {
      let bar = hit;
      while (bar && !/fixed|sticky/.test(getComputedStyle(bar).position)) bar = bar.parentElement;
      // A card may be higher than the room between two bars: what has the focus is its name.
      const own = el.getBoundingClientRect();
      const itself = face === el ? null : document.elementFromPoint(own.left + own.width / 2, own.top + own.height / 2);
      if (bar && !bar.contains(el) && !(itself && face.contains(itself))) add("covered", el, `Has the keyboard's focus under a bar (${origin(bar)}).`);
    }
    if (!el.matches(":focus-visible")) continue;
    const style = getComputedStyle(el);
    const width = style.outlineStyle === "none" ? 0 : Number.parseFloat(style.outlineWidth);
    if (width >= 1) {
      const offset = Number.parseFloat(style.outlineOffset) || 0;
      const own = el.getBoundingClientRect();
      const under = offset >= 0 ? ground(el.parentElement) : ground(el);
      const ring = rgba(style.outlineColor);
      if (under && ring[3] > 0.2) {
        const ratio = contrast(ring.slice(0, 3).map((channel, index) => channel * ring[3] + under[index] * (1 - ring[3])), under);
        // Dark outside and light inside: one of the two shows on any photo.
        const twin = [getComputedStyle(el, "::after").boxShadow, style.boxShadow].find((shadow) => /inset/.test(shadow)) ?? "";
        const inner = /inset/.test(twin) ? rgba(twin.match(/rgba?\([^)]*\)|color\([^)]*\)/)?.[0] ?? "") : null;
        if (ratio < 2.95 && !(inner && contrast(inner.slice(0, 3), ring.slice(0, 3)) >= 3)) add("focus-ring", el, `The ring is ${Math.round(ratio * 100) / 100}:1 against what lies around it (needs 3:1).`);
      }
      for (let node = el.parentElement; node && node !== document.body && offset + width > 0; node = node.parentElement) {
        const parent = getComputedStyle(node);
        if (!/hidden|clip|auto|scroll/.test(`${parent.overflowX} ${parent.overflowY}`)) continue;
        const clip = node.getBoundingClientRect();
        const reach = offset + width;
        const lost = Math.max(clip.left - (own.left - reach), own.right + reach - clip.right, clip.top - (own.top - reach), own.bottom + reach - clip.bottom);
        if (lost > 1.5 && lost <= reach + 0.5) { add("focus-ring", el, `${Math.round(lost * 10) / 10} px of the ring are cut off.`); break; }
      }
    }
  }
  document.activeElement?.blur?.();
  if (!open) {
    for (const link of [...document.querySelectorAll('main a[href^="#"]')].slice(0, 12)) {
      const target = document.getElementById(decodeURIComponent(link.hash.slice(1)));
      if (!target || !link.checkVisibility({ visibilityProperty: true }) || !target.checkVisibility()) continue;
      target.scrollIntoView();
      await frame();
      const box = target.getBoundingClientRect();
      const bars = [...document.querySelectorAll("header,header *,main *")].filter((el) => /fixed|sticky/.test(getComputedStyle(el).position) && !target.contains(el) && !el.contains(target)).map((el) => ({ el, box: el.getBoundingClientRect() })).filter(({ box: bar }) => bar.height > 0 && bar.top < innerHeight / 3 && bar.bottom > 0 && bar.width > innerWidth * 0.4 && bar.bottom < innerHeight / 2);
      const deepest = bars.sort((a, b) => b.box.bottom - a.box.bottom)[0];
      const start = target.querySelector("h1,h2,h3,h4,p,span")?.getBoundingClientRect() ?? box;
      if (deepest && start.top < deepest.box.bottom - 2 && start.height > 0 && start.bottom > 0) add("covered", target, `"${words(link)}" brings it ${Math.round(deepest.box.bottom - start.top)} px under a bar (${origin(deepest.el)}).`);
    }
    scrollTo(0, 0);
  }
  return findings;
}

/**
 * How far the page's parts move in the document while the buyer only scrolls
 * (a header that shrinks and gives its room back): the browser counts no
 * layout shift for it, and what the finger aimed at is gone. Leaves the page
 * at its top; null when nothing moved.
 */
export async function measureScrollJump() {
  // A column that follows the scroll moves because it should.
  const follows = (el) => { for (let node = el; node; node = node.parentElement) if (/sticky|fixed/.test(getComputedStyle(node).position)) return true; return false; };
  const parts = [...document.querySelectorAll("main, main h1, main h2, main section")].filter((el) => el.checkVisibility() && el.getBoundingClientRect().height > 0 && !follows(el)).slice(0, 12);
  const places = () => parts.map((el) => el.getBoundingClientRect().top + scrollY);
  scrollTo({ top: 0, behavior: "instant" });
  await new Promise((done) => setTimeout(done, 450));
  const before = places();
  scrollTo({ top: 200, behavior: "instant" });
  await new Promise((done) => setTimeout(done, 450));
  const after = places();
  scrollTo({ top: 0, behavior: "instant" });
  const moved = after.map((top, index) => Math.round((top - before[index]) * 10) / 10);
  const most = moved.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
  return Math.abs(most) > 1 ? most : null;
}

/**
 * What a page looks like, as one number: every drawn element's place and
 * look, and the markup. Two pages with the same number are the same page to a
 * buyer, so a setting between them did nothing.
 */
export function pageFingerprint() {
  let hash = 0x811c9dc5;
  const take = (text) => { for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0; };
  const KEYS = ["color", "backgroundColor", "backgroundImage", "borderTopWidth", "borderTopColor", "borderTopLeftRadius", "boxShadow", "fontFamily", "fontSize", "fontWeight", "letterSpacing", "lineHeight", "textTransform", "objectFit", "opacity", "position", "display"];
  let count = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (el.matches("script,style,template,noscript")) continue;
    // An icon's lines: which they are and how heavy, not where each stands.
    if (el.matches("svg *")) {
      if (el.closest("svg").checkVisibility({ visibilityProperty: true, opacityProperty: true })) take(`${el.tagName}${["d", "points", "x", "y", "r", "cx", "cy", "x1", "y1", "x2", "y2", "width", "height"].map((key) => el.getAttribute(key) ?? "").join(",")}|${getComputedStyle(el).strokeWidth}`);
      continue;
    }
    count += 1;
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    // What a theme draws beside the markup: a card's edge, a shade over a photo.
    for (const pseudo of ["::before", "::after"]) {
      const drawn = getComputedStyle(el, pseudo);
      if (drawn.content !== "none" && drawn.display !== "none") take(`${pseudo}${drawn.width},${drawn.height}|${KEYS.map((key) => drawn[key]).join("|")}`);
    }
    take(`${el.tagName}${Math.round(box.left)},${Math.round(box.top)},${Math.round(box.width)},${Math.round(box.height)}|${KEYS.map((key) => style[key]).join("|")}`);
  }
  // A closed menu of another kind is still another menu.
  return `${hash.toString(16)}-${count}`;
}

/**
 * What a button says for a moment ("Added"), in the time a page is measured nobody sees it: each main button is given
 * its word and asked whether it stands whole on one line, in the button's own width, and moves nothing.
 */
export function measureMoments() {
  const found = [];
  const word = document.querySelector("[data-added-text]")?.dataset.addedText || "Added";
  const pen = new OffscreenCanvas(1, 1).getContext("2d");
  for (const button of document.querySelectorAll(".button-main")) {
    if (!button.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || button.disabled || button.dataset.done) continue;
    const before = button.getBoundingClientRect();
    button.dataset.done = button.dataset.word ?? word.replaceAll(" ", "\u00a0");
    const style = getComputedStyle(button, "::before");
    const text = [...style.content.matchAll(/"((?:[^"\\]|\\.)*)"|attr\(([\w-]+)\)/g)].map(([, own, name]) => own ?? button.getAttribute(name) ?? "").join("");
    const after = button.getBoundingClientRect();
    if (text.trim() && style.position === "absolute") {
      pen.font = style.font;
      pen.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
      const wide = (words) => pen.measureText(style.textTransform === "uppercase" ? words.toUpperCase() : words).width;
      const room = before.width - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
      const lines = Number.parseFloat(style.height) / Number.parseFloat(style.lineHeight);
      const parts = text.trim().split(/ +/);
      const box = { x: before.left + scrollX, y: before.top + scrollY, w: before.width, h: before.height };
      const what = text.replace(/\s+/g, " ").trim();
      if (Math.max(...parts.slice(0, 1).map(wide)) > room || (wide(text.trim()) > room && lines > 1.5)) found.push({ rule: "moment-breaks", at: button.dataset.sxBuy ?? button.className, what, message: `"${what}" needs ${Math.round(wide(text.trim()))} px and has ${Math.round(room)}.`, box });
      else if (Math.abs(after.width - before.width) > 0.5 || Math.abs(after.height - before.height) > 0.5) found.push({ rule: "moment-breaks", at: button.dataset.sxBuy ?? button.className, what, message: `The button changes its size while it says "${what}".`, box });
    }
    delete button.dataset.done;
  }
  return found;
}

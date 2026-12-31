/**
 * The theme editor's bridge: a small inline script the Layout adds to a
 * page only while a valid theme preview renders it (never to a buyer's
 * page, so buyers pay nothing). Inside the dashboard's editor frame it says
 * hello to the dashboard origin from Platform settings and, once the editor
 * answers:
 *
 * - reports where each marked part is (`layout`), what the pointer is over
 *   and what a click selects; the editor draws outlines in its own overlay,
 *   so nothing here changes the page's layout;
 * - applies the editor's unsaved edits without a reload: theme tokens as
 *   custom properties, a text setting in place, sections moved or hidden,
 *   sections drawn by the preview-only render route and theme settings
 *   painted by the preview-only paint route (both same-origin POSTs that
 *   carry the preview cookie);
 * - says when the page's first screen is complete (`drawn`), so the editor
 *   brings a frame up only then, and keeps a picture of it in this browser
 *   (the page's HTML without scripts) for the next time the editor opens;
 * - scrolls only when the editor asks to reveal a part outside the view;
 * - measures how a banner's words read on the photo under them when the
 *   merchant chose no shade (`words`), so the editor can warn;
 * - acknowledges each command (`ack` with its `seq`) once applied, so the
 *   editor sends again what a navigation or reload lost.
 *
 * Messages are read only from the parent window at the dashboard's exact
 * origin, and sent only there.
 */
import {
  THEME_APP_TEXT_FIELD,
  THEME_EDITOR_SOURCE,
  THEME_TEXT_FIELDS,
  THEME_PREVIEW_BODY_MAX,
  THEME_PREVIEW_FORWARDED_KEYS,
  THEME_PREVIEW_PARTS,
  THEME_PREVIEW_MARKS_MAX,
  THEME_PREVIEW_PAINT_PATH,
  THEME_PREVIEW_PICTURE_KEY,
  THEME_PREVIEW_PICTURES,
  THEME_PREVIEW_RENDER_PATH,
  THEME_PREVIEW_SOURCE,
} from "@scalius/shared/theme-editor-bridge";
import { serializeJsonForInlineScript } from "@/lib/safe-json";
import { CANVAS_GRID } from "@/lib/theme-paint";

const json = serializeJsonForInlineScript;

/**
 * The bridge: constant code, so the page policy names it by its hash. The
 * dashboard origin and the document the page is drawn from ride on its
 * element (`themePreviewBridgeAttributes`); without an origin it does nothing.
 */
export const THEME_PREVIEW_BRIDGE_SCRIPT = `(() => {
  const own = document.currentScript;
  const DASHBOARD = own && own.getAttribute("data-dashboard");
  if (!DASHBOARD) return;
  const SHOWS = { kind: own.getAttribute("data-kind"), revision: Number(own.getAttribute("data-revision")) };
  const SELF = ${json(THEME_PREVIEW_SOURCE)};
  const EDITOR = ${json(THEME_EDITOR_SOURCE)};
  const RENDER = ${json(THEME_PREVIEW_RENDER_PATH)};
  const PAINT = ${json(THEME_PREVIEW_PAINT_PATH)};
  const KEYS = ${json(THEME_PREVIEW_FORWARDED_KEYS)};
  const MAX_MARKS = ${THEME_PREVIEW_MARKS_MAX};
  const SHOWN = ${json(THEME_PREVIEW_PARTS)};
  const MAX_BODY = ${THEME_PREVIEW_BODY_MAX};
  const MARK = "data-theme-section-id";
  const FIELD = "data-theme-field";
  const FIELDS = ${json(THEME_TEXT_FIELDS)};
  const APP_FIELD = new RegExp(${json(THEME_APP_TEXT_FIELD.source)});
  const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
  const NAME = /^[a-z0-9-]{1,64}$/;
  const VALUE = /^[^;{}<>\\\\]{0,240}$/;
  const parent = window.parent;
  if (parent === window) return;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const post = (message) => parent.postMessage(Object.assign({ source: SELF }, message), DASHBOARD);
  const valid = (id) => typeof id === "string" && ID.test(id) ? id : null;
  const find = (id) => document.querySelector("[" + MARK + '="' + id + '"]');
  // A part of a page may be several elements, each with its mark: the first is found, all are asked and measured.
  const parts = (id) => Array.from(document.querySelectorAll("[" + MARK + '="' + id + '"]'));
  const owner = (target) => target instanceof Element ? target.closest("[" + MARK + "]") : null;
  const marks = () => [...new Set(Array.from(document.querySelectorAll("[" + MARK + "]"), (element) => valid(element.getAttribute(MARK))).filter(Boolean))].slice(0, MAX_MARKS);
  let connected = false;
  let inspector = true;
  let hovered = null;
  let selectedField = null;
  // An app section's fields are its setting keys (the SDK's editable()); a platform section's are named.
  const appSection = (section) => section.getAttribute("data-home-section") === "app";
  const allowed = (section, field) => typeof field === "string" && (appSection(section) ? APP_FIELD.test(field) : FIELDS.includes(field));
  const fieldElement = (id, field) => {
    const section = valid(id) && find(id);
    if (!section || !allowed(section, field)) return null;
    const found = parts(id).flatMap((part) => Array.from(part.querySelectorAll("[" + FIELD + '="' + field + '"]')).filter((element) => owner(element) === part));
    return found.length === 1 ? found[0] : null;
  };
  const fieldAt = (target, section) => {
    const element = target instanceof Element && target.closest("[" + FIELD + "]");
    const field = element && element.getAttribute(FIELD);
    return element && owner(element) === section && allowed(section, field) ? field : null;
  };
  // A mark may be display:contents: measure what it holds. Any other mark is
  // its own box (what it holds may overflow it: a sticky bar, a popover).
  // A nested display:contents element (an app component's wrapper) has no
  // box of its own, so a Range over the mark would skip what it holds: the
  // children's boxes are unioned, descending through such wrappers.
  const box = (element) => {
    if (getComputedStyle(element).display !== "contents") return element.getBoundingClientRect();
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const child of element.children) {
      // A fixed bar (an order bar on phones) is the viewport's, not the section's.
      if (getComputedStyle(child).position === "fixed") continue;
      const rect = box(child);
      if (!rect.width && !rect.height) continue;
      left = Math.min(left, rect.left); top = Math.min(top, rect.top);
      right = Math.max(right, rect.right); bottom = Math.max(bottom, rect.bottom);
    }
    if (right > left || bottom > top) return new DOMRect(left, top, right - left, bottom - top);
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = range.getBoundingClientRect();
    return rect.width || rect.height ? rect : element.getBoundingClientRect();
  };
  const measure = () => {
    if (!connected) return;
    const boxes = {};
    let count = 0;
    for (const element of document.querySelectorAll("[" + MARK + "]")) {
      const id = valid(element.getAttribute(MARK));
      if (!id || element.closest("[hidden]") || (!boxes[id] && count >= MAX_MARKS)) continue;
      const known = boxes[id];
      // Beside its part's other elements a fixed one is the viewport's, not the part's.
      if (known && getComputedStyle(element).position === "fixed") continue;
      const rect = box(element);
      if (!rect.width && !rect.height) continue;
      if (!known) count += 1;
      boxes[id] = known
        ? { left: Math.min(known.left, rect.left), top: Math.min(known.top, rect.top), right: Math.max(known.right, rect.right), bottom: Math.max(known.bottom, rect.bottom) }
        : { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    }
    const rects = Object.fromEntries(Object.entries(boxes).map(([id, { left, top, right, bottom }]) => [id, [left, top, right - left, bottom - top].map(Math.round)]));
    let field = null;
    const element = selectedField && fieldElement(selectedField.id, selectedField.field);
    if (element && !element.closest("[hidden]")) {
      const rect = box(element);
      if (rect.width > 0 && rect.height > 0) field = { ...selectedField, rect: [rect.left, rect.top, rect.width, rect.height] };
    }
    post({ type: "layout", rects, field, scrollY: Math.round(window.scrollY), height: document.documentElement.scrollHeight });
    void readWords();
  };
  // Banner words with no shade (HeroCopy's data-words-bare) against the photo
  // under them: the contrast nine tenths of it reach, per section, worst
  // banner first. The photo is read from this origin (/media, whatever host the
  // page took it from), where a canvas may; one from elsewhere is not judged.
  const PHOTO = /\\/media\\/[^/]+(?:\\/\\d+\\.webp)?$/;
  const photos = new Map();
  const judged = new WeakMap();
  let told = "{}";
  let reading = 0;
  const photoAt = (path) => {
    if (!photos.has(path)) photos.set(path, fetch(path).then((response) => response.ok ? response.blob() : Promise.reject()).then((blob) => createImageBitmap(blob)).catch(() => null));
    return photos.get(path);
  };
  const light = (rgb) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const value = rgb[index] / 255;
    return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
  const readWords = async () => {
    const mine = ++reading;
    const ratios = {};
    for (const copy of document.querySelectorAll("[data-words-bare]")) {
      const section = owner(copy);
      const id = section && !section.closest("[hidden]") && valid(section.getAttribute(MARK));
      const image = copy.parentElement.querySelector("img");
      const path = image && (PHOTO.exec(new URL(image.currentSrc || image.src, location.href).pathname) || [])[0];
      const lines = Array.from(copy.querySelectorAll(".hero-copy-heading, .hero-copy-text"), (line) => line.getBoundingClientRect()).filter((rect) => rect.width && rect.height);
      if (!id || !path || !lines.length) continue;
      const frame = image.getBoundingClientRect();
      const { color } = getComputedStyle(copy);
      const { objectPosition } = getComputedStyle(image);
      const boxes = lines.map((rect) => [rect.left - frame.left, rect.top - frame.top, rect.width, rect.height].map(Math.round));
      const key = [path, color, objectPosition, Math.round(frame.width), Math.round(frame.height), boxes].join("|");
      let known = judged.get(copy);
      if (!known || known.key !== key) {
        const photo = await photoAt(path);
        if (mine !== reading) return;
        if (!photo) continue;
        // As object-fit: cover draws it.
        const scale = Math.max(frame.width / photo.width, frame.height / photo.height);
        const at = objectPosition.split(" ").map((value) => parseFloat(value) / 100);
        const left = (photo.width * scale - frame.width) * at[0];
        const top = (photo.height * scale - frame.height) * at[1];
        const ink = light(color.match(/[0-9.]+/g).map(Number));
        const contrasts = [];
        for (const [x, y, width, height] of boxes) {
          // One cell about every 12px: a letter's surroundings, not a pixel's noise.
          const canvas = document.createElement("canvas");
          canvas.width = Math.min(64, Math.ceil(width / 12));
          canvas.height = Math.min(32, Math.ceil(height / 12));
          const context = canvas.getContext("2d");
          context.imageSmoothingQuality = "high";
          context.drawImage(photo, (x + left) / scale, (y + top) / scale, width / scale, height / scale, 0, 0, canvas.width, canvas.height);
          const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
          for (let cell = 0; cell < data.length; cell += 4) {
            const under = light(data.subarray(cell, cell + 3));
            contrasts.push((Math.max(ink, under) + 0.05) / (Math.min(ink, under) + 0.05));
          }
        }
        contrasts.sort((a, b) => a - b);
        known = { key, ratio: Math.floor(contrasts[Math.floor(contrasts.length / 10)] * 10) / 10 };
        judged.set(copy, known);
      }
      ratios[id] = Math.min(ratios[id] || Infinity, known.ratio);
    }
    const now = JSON.stringify(ratios);
    if (now === told) return;
    told = now;
    post({ type: "words", ratios });
  };
  // Scrolls and resizes report once per frame. A hidden frame (a reload
  // waiting to swap in) may get no animation frames: a timer stands in.
  let queued = false;
  const report = () => {
    if (!connected || queued) return;
    queued = true;
    const run = () => {
      if (!queued) return;
      queued = false;
      measure();
    };
    requestAnimationFrame(run);
    setTimeout(run, 50);
  };
  // The first layout goes with ready: outlines never wait for a frame.
  const ready = () => {
    told = "{}";
    post({ type: "ready", path: location.pathname, marks: marks(), fields: 1 });
    observe();
    measure();
  };
  const ack = (seq, extra) => {
    if (typeof seq === "number") post(Object.assign({ type: "ack", seq }, extra || {}));
  };
  // Parts that change size (images loading, a carousel) move the outlines.
  const sizes = "ResizeObserver" in window ? new ResizeObserver(report) : null;
  const observe = () => {
    if (!sizes) return;
    sizes.disconnect();
    sizes.observe(document.body);
    for (const element of document.querySelectorAll("[" + MARK + "]")) sizes.observe(element);
  };
  // The slide being edited stays on show, also after a render draws its carousel again.
  let slide = null;
  let showing = false;
  const showSlide = () => {
    const element = slide && find(slide.id);
    if (!element) return;
    showing = true;
    for (const dot of element.querySelectorAll('[data-carousel-type] [data-nav-index="' + slide.index + '"]')) dot.click();
    showing = false;
  };
  const reveal = (id) => {
    const element = find(id);
    if (element) bring(element);
  };
  // What a setting of the design is seen on (THEME_PREVIEW_PARTS). Pressing a choice must show it, wherever the page stood.
  const PARTS = { cards: 'main [data-theme-component="product-card"]', photos: "main .gallery", options: 'main [data-buy-part="options"]', buttons: 'main [data-buy-part="actions"]', details: 'main [data-product-module="description"]' };
  const inSight = (selector) => Array.from(document.querySelectorAll(selector)).find((element) => { const { width, height } = box(element); return width > 0 && height > 0; });
  const scrollPage = (top) => window.scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  /** What stands open for the setting being chosen: drawn again, it is opened again. */
  let opened = null;
  /** The menu, if it stands open: a panel on a computer, a sheet on a phone. */
  const openMenu = () => { const menu = document.getElementById("mobile-menu-panel"); return menu && (menu.open || menu.matches(":popover-open")) ? menu : null; };
  const putAway = () => {
    if (!opened) return;
    if (opened === "menu") {
      const menu = openMenu();
      const close = menu && menu.open && menu.querySelector("[data-sheet-close]");
      showing = true;
      if (close) close.click();
      else if (menu) menu.hidePopover();
      showing = false;
    } else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    opened = null;
  };
  const openPart = (part) => {
    opened = part;
    if (part === "menu") {
      if (openMenu()) return;
      const opener = inSight("[data-menu-open]");
      showing = true;
      if (opener) opener.click();
      showing = false;
      return;
    }
    // As after a buyer's own press on "Add to cart": the drawer, the note or the bar, whichever the shop has.
    const bar = document.querySelector("[data-cart-bar]");
    const was = bar && bar.hidden;
    if (bar) bar.hidden = false;
    if (bar && getComputedStyle(bar).display !== "none") {
      const price = inSight("main .price");
      for (const [slot, words] of [["count", "1"], ["sum", price ? price.textContent.trim() : ""]]) { const place = bar.querySelector("[data-cart-bar-" + slot + "]"); if (place && was) place.textContent = words; }
      return;
    }
    if (bar) bar.hidden = was;
    if (document.body.getAttribute("data-cart-after") !== "page") document.dispatchEvent(new CustomEvent("open-cart", { detail: { addedLineKey: "preview" } }));
  };
  const showPart = (part) => {
    if (part !== opened) putAway();
    const over = document.querySelector(".hdr[data-over]");
    if (part === "footer") { const footer = find("footer"); if (footer) bring(footer); }
    else if (part === "header" && over) scrollPage(Math.round(window.innerHeight * 0.9));
    else if (PARTS[part]) {
      // Of the cards, the first with a thing on white: a photo that fills its frame hides the ground the shop gives it.
      const element = part === "cards" && inSight('main .product-photo-frame[data-ground="white"], main .product-photo-frame[data-ground="clear"]')?.closest(PARTS.cards) || inSight(PARTS[part]);
      if (element) bring(element);
    }
    else if (part !== null && part !== "added") scrollPage(0);
    if (part === "menu" || part === "added") openPart(part);
  };
  const bring = (element) => {
    const rect = box(element);
    const margin = 24;
    // The page's own scroll padding: what its sticky header covers.
    const covered = margin + (parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0);
    const view = window.innerHeight;
    if (rect.top >= covered && rect.bottom <= view - margin) return;
    const top = rect.top < covered || rect.height > view - covered - margin
      ? window.scrollY + rect.top - covered
      : window.scrollY + rect.bottom - view + margin;
    scrollPage(top);
  };
  const attribute = (name, value) => {
    if (/^data-(theme|card)-[a-z0-9-]+$/.test(name) && typeof value === "string") document.body.setAttribute(name, value);
  };
  const tokens = (vars, attributes, grid) => {
    if (!vars || typeof vars !== "object") return;
    const entries = Object.entries(vars).slice(0, MAX_MARKS);
    for (const target of [document.documentElement, document.body]) {
      for (const [name, value] of entries) {
        if (NAME.test(name) && typeof value === "string" && VALUE.test(value)) target.style.setProperty("--" + name, value);
      }
    }
    for (const [name, value] of Object.entries(attributes || {})) attribute(name, value);
    const style = document.querySelector("style[data-theme-tokens]");
    const [start, end] = ${json(CANVAS_GRID)};
    const css = style ? style.textContent : "";
    const at = css.indexOf(start);
    // The rules are the dashboard's own constants with the theme's choices; nothing in them loads or leaves the page.
    if (at >= 0 && typeof grid === "string" && grid.length < 20000 && !grid.includes("url(") && !grid.includes("@import") && !css.includes(start + grid + end)) {
      style.textContent = css.slice(0, at + start.length) + grid + css.slice(css.indexOf(end, at));
    }
    report();
  };
  const patchText = (id, field, value) => {
    // Bodies own paragraph children. Unknown/absent/duplicate targets await the
    // canonical render already scheduled by the dashboard, without guessing.
    if (typeof value !== "string" || !value.trim() || value.length > 8000) return;
    const element = fieldElement(id, field);
    if (!element || (field === "body" && !appSection(find(id)))) return;
    element.textContent = value;
    report();
  };
  // A section's own style, on the frame its markup sits in (SectionFrame.astro); the render that follows is the truth.
  const styleFrame = (message) => {
    const unit = unitOf(valid(message.id) && find(message.id));
    if (!unit || typeof message.css !== "string" || !VALUE.test(message.css.replaceAll(";", ""))) return;
    let frame = unit.querySelector(":scope > [data-section-frame]");
    if (!frame) {
      frame = document.createElement("div");
      frame.setAttribute("data-section-frame", "");
      frame.append(...unit.childNodes);
      unit.append(frame);
    }
    frame.style.cssText = message.css;
    for (const [name, value] of [["data-section-scheme", message.scheme], ["data-section-hide", message.hideOn]]) {
      if (valid(value)) frame.setAttribute(name, value);
      else frame.removeAttribute(name);
    }
    report();
  };
  const unitOf = (element) => element && (element.closest("[data-home-render-unit]") || element);
  const arrange = (region, order) => {
    const root = document.querySelector('[data-theme-region="' + region + '"]');
    if (!root || !Array.isArray(order)) return;
    const shown = new Set();
    order.forEach((id) => {
      const unit = valid(id) && unitOf(root.querySelector("[" + MARK + '="' + id + '"]'));
      if (!unit || unit.parentElement !== root || shown.has(unit)) return;
      shown.add(unit);
      unit.hidden = false;
      unit.style.setProperty("--phone-order", String(shown.size));
      root.append(unit);
    });
    for (const unit of root.children) if (!shown.has(unit) && unit.hasAttribute("data-home-render-unit")) unit.hidden = true;
    report();
  };
  // Scripts in swapped markup: inline ones run again; the page's bundled
  // scripts set up new parts on astro:page-load (idempotent initializers).
  const activate = (root) => {
    for (const old of root.querySelectorAll("script")) {
      if (old.src || old.type === "module") continue;
      const script = document.createElement("script");
      for (const attribute of old.attributes) script.setAttribute(attribute.name, attribute.value);
      script.textContent = old.textContent;
      old.replaceWith(script);
    }
    document.dispatchEvent(new Event("astro:page-load"));
    showSlide();
  };
  const send = async (route, body, accept) => {
    const text = JSON.stringify(body);
    if (text.length > MAX_BODY) return null;
    const response = await fetch(route, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: accept },
      body: text,
    });
    if (response.status === 401) {
      post({ type: "expired" });
      return null;
    }
    return response.ok ? response : null;
  };
  // The newest revision of each thing an edit touches: an answer drawn from an
  // older one never undoes it (words typed while a section was being drawn).
  const touched = {};
  const touches = (message) => message.type === "tokens" || message.type === "paint" ? "paint"
    : message.type === "arrange" ? "regions"
    : message.type === "render" ? (typeof message.body.only === "string" ? "unit:" + message.body.only : "regions")
    : "unit:" + message.id;
  const fresh = (revision, key) => revision === 0 || (key === "regions" ? Object.keys(touched).filter((each) => each !== "paint") : key === "paint" ? [key] : [key, "regions"])
    .every((each) => revision >= (touched[each] || 0));
  const latest = {};
  const render = async (body, revision) => {
    const key = touches({ type: "render", body });
    const ticket = (latest[key] = (latest[key] || 0) + 1);
    const response = await send(RENDER, body, "text/html");
    if (ticket !== latest[key] || !fresh(revision, key)) return "stale";
    if (!response) return false;
    const template = document.createElement("template");
    template.innerHTML = await response.text();
    if (ticket !== latest[key] || !fresh(revision, key)) return "stale";
    // An app section, skin or block the editor just added brings its app's
    // stylesheet: link the ones the head lacks before the markup lands.
    const linked = new Set(Array.from(document.head.querySelectorAll("link[data-app-stylesheet]"), (link) => link.getAttribute("href")));
    for (const link of Array.from(template.content.querySelectorAll("link[data-app-stylesheet]"))) {
      const href = link.getAttribute("href");
      if (href && href.startsWith("/_x/") && !linked.has(href)) {
        linked.add(href);
        document.head.append(link);
      } else link.remove();
    }
    const regions = Array.from(template.content.querySelectorAll("[data-theme-region]"));
    if (regions.some((fresh) => !document.querySelector('[data-theme-region="' + fresh.getAttribute("data-theme-region") + '"]'))) return false;
    for (const fresh of regions) {
      document.querySelector('[data-theme-region="' + fresh.getAttribute("data-theme-region") + '"]').replaceWith(fresh);
      activate(fresh);
    }
    const unit = template.content.querySelector("[data-home-render-unit]");
    if (typeof body.only === "string" && !unit) {
      // Losing a visible unit can merge banner rows. Keep its slot until the
      // editor reconciles canonical regions; a newer empty edit must still resync.
      const current = unitOf(find(body.only));
      if (current && !current.hidden) return "stale";
    } else if (unit && !template.content.querySelector("[data-theme-region]")) {
      const current = unitOf(find(body.only));
      // A pending region render may have removed this slot since dispatch.
      // Only canonical regions can split a banner row to restore the section.
      if (!current) return "stale";
      // Unit settings do not move its slot. Data-free renders need not read
      // every sibling merely to recompute this region's phone ordinal.
      const order = current.style.getPropertyValue("--phone-order");
      if (order) unit.style.setProperty("--phone-order", order);
      if (current.hasAttribute("data-phone-order")) unit.setAttribute("data-phone-order", current.getAttribute("data-phone-order"));
      current.replaceWith(unit);
      activate(unit);
    }
    observe();
    measure();
    return true;
  };
  let painted = 0;
  const paint = async (theme, revision) => {
    const ticket = ++painted;
    const response = await send(PAINT, { theme }, "application/json");
    if (ticket !== painted || !fresh(revision, "paint")) return "stale";
    if (!response) return false;
    const result = await response.json();
    if (ticket !== painted || !fresh(revision, "paint")) return "stale";
    const tokensStyle = document.querySelector("style[data-theme-tokens]");
    const fontsStyle = document.querySelector("style[data-theme-fonts]");
    if (tokensStyle && typeof result.css === "string") tokensStyle.textContent = result.css;
    if (fontsStyle && typeof result.fonts === "string") fontsStyle.textContent = result.fonts;
    // The painted block is now the truth: drop the instant token overrides.
    for (const target of [document.documentElement, document.body]) {
      for (const name of Array.from(target.style)) if (name.startsWith("--")) target.style.removeProperty(name);
    }
    if (result.attributes && typeof result.attributes === "object") {
      for (const name of Array.from(document.body.getAttributeNames())) {
        if ((name.startsWith("data-theme-") || name.startsWith("data-card-")) && !(name in result.attributes)) document.body.removeAttribute(name);
      }
      for (const [name, value] of Object.entries(result.attributes)) attribute(name, value);
    }
    // The colour scheme the editor shows (lib/color-scheme.ts settles \`system\` the same way).
    const scheme = result.colorScheme;
    if (scheme === "light" || scheme === "dark") document.documentElement.setAttribute("data-color-scheme", scheme);
    else if (scheme === "system") document.documentElement.setAttribute("data-color-scheme", window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    else document.documentElement.removeAttribute("data-color-scheme");
    report();
    return true;
  };
  // The first screen is complete once its scripts ran and its fonts and photos
  // are there: a page behind the shown one comes up only then. One slow photo
  // never holds it for long.
  const inView = (element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
  };
  const arrives = (element) => new Promise((done) => {
    element.addEventListener("load", done, { once: true });
    element.addEventListener("error", done, { once: true });
  });
  let place = null;
  const complete = async () => {
    if (document.readyState === "loading") await new Promise((done) => document.addEventListener("DOMContentLoaded", done, { once: true }));
    if (place !== null) window.scrollTo(0, place);
    void document.body.offsetHeight;
    await Promise.all([document.fonts && document.fonts.ready, ...Array.from(document.querySelectorAll("img")).filter(inView)
      .map((image) => (image.complete ? Promise.resolve() : arrives(image)).then(() => image.decode && image.decode()).catch(() => {}))]);
  };
  const drawn = async () => {
    await Promise.race([complete(), wait(900)]);
    // Two frames put what arrived on the screen; a timer stands in where none are drawn.
    await Promise.race([new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))), wait(80)]);
    post({ type: "drawn" });
    keepPicture();
  };
  // The last picture of the page: its first two screens as they stand, without
  // scripts, for the embed page to show while the next one loads.
  let pictureTimer = 0;
  const keepPicture = () => {
    clearTimeout(pictureTimer);
    pictureTimer = setTimeout(() => takePicture().catch(() => {}), 1500);
  };
  const takePicture = async () => {
    if (SHOWS.kind !== "draft" || window.scrollY > 8 || !window.caches) return;
    // A document of its own: nothing in the copy runs or loads.
    const copy = document.implementation.createHTMLDocument("").importNode(document.documentElement, true);
    const twins = copy.querySelectorAll("body *");
    const drop = Array.from(copy.querySelectorAll('head > :not(style, link[rel=stylesheet], meta[name=viewport])'));
    document.querySelectorAll("body *").forEach((element, index) => {
      const twin = twins[index];
      if (element.matches("script, noscript, template, iframe, video, canvas, link:not([rel=stylesheet])") || element.getBoundingClientRect().top > window.innerHeight * 2) return drop.push(twin);
      if (element.shadowRoot && !twin.shadowRoot) {
        const sheets = Array.from(element.shadowRoot.adoptedStyleSheets, (sheet) => "<style>" + Array.from(sheet.cssRules, (rule) => rule.cssText).join("") + "</style>");
        twin.attachShadow({ mode: "open", serializable: true }).innerHTML = sheets.join("") + element.shadowRoot.innerHTML;
      }
      if (element.tagName === "IMG") {
        for (const name of ["srcset", "sizes", "loading"]) twin.removeAttribute(name);
        twin.setAttribute("src", element.currentSrc || element.src);
      } else if (element.tagName === "SOURCE") drop.push(twin);
    });
    for (const element of drop) element.remove();
    const shell = copy.cloneNode(false).outerHTML;
    const html = "<!doctype html>" + shell.slice(0, shell.lastIndexOf("</")) + (copy.getHTML ? copy.getHTML({ serializableShadowRoots: true }) : copy.innerHTML) + "</html>";
    if (html.length > 1500000) return;
    const pictures = await caches.open(${json(THEME_PREVIEW_PICTURES)});
    const key = ${json(THEME_PREVIEW_PICTURE_KEY)} + encodeURIComponent(location.pathname + location.search);
    await pictures.delete(key);
    await pictures.put(key, new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
    // The oldest go first.
    for (const old of (await pictures.keys()).slice(0, -12)) await pictures.delete(old);
  };
  // A transport retry reuses the in-flight work or its completed acknowledgement.
  const inflight = new Set();
  const completed = new Map();
  const asynchronous = (message, task) => {
    const seq = Number.isSafeInteger(message.seq) && message.seq > 0 ? message.seq : null;
    if (seq !== null && completed.has(seq)) return ack(seq, completed.get(seq));
    if (seq !== null && inflight.has(seq)) return;
    if (seq !== null) inflight.add(seq);
    Promise.resolve().then(task).catch(() => false).then((result) => {
      const extra = result === "stale" ? { status: "stale" }
        : result !== true ? { status: "failed" }
        : message.type === "render" ? { marks: marks() } : undefined;
      if (result === true && opened) openPart(opened);
      if (result !== true && result !== "stale") post({ type: "render-failed" });
      if (seq !== null) {
        inflight.delete(seq);
        completed.set(seq, extra);
        if (completed.size > 64) completed.delete(completed.keys().next().value);
      }
      ack(message.seq, extra);
    });
  };
  window.addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== DASHBOARD) return;
    const message = event.data;
    if (!message || typeof message !== "object" || message.source !== EDITOR) return;
    if (message.type === "connect") {
      inspector = message.inspector !== false;
      if (typeof message.scrollY === "number") {
        place = message.scrollY;
        window.scrollTo(0, place);
      }
      connected = true;
      ready();
      void drawn();
      return;
    }
    if (!connected) return;
    const edits = ["tokens", "frame", "text", "arrange", "render", "paint"].includes(message.type);
    if (message.revision !== undefined && (!Number.isSafeInteger(message.revision) || message.revision <= 0)) return;
    const revision = message.revision || 0;
    if (edits) {
      if (message.type === "render" && (!message.body || typeof message.body !== "object")) return;
      const key = touches(message);
      if (!fresh(revision, key)) return ack(message.seq, { status: "stale" });
      touched[key] = Math.max(touched[key] || 0, revision);
      keepPicture();
    }
    switch (message.type) {
      case "inspector":
        inspector = message.on === true;
        if (!inspector) { selectedField = null; post({ type: "hover", id: null }); report(); }
        break;
      case "reveal":
        if (!valid(message.id)) break;
        slide = Number.isInteger(message.slide) ? { id: message.id, index: message.slide } : null;
        putAway();
        reveal(message.id);
        showSlide();
        break;
      case "show":
        if (message.part === null || SHOWN.includes(message.part)) showPart(message.part);
        break;
      case "field":
        // Checked against its section when measured (the section may draw later).
        selectedField = message.target && valid(message.target.id) && typeof message.target.field === "string"
          && (FIELDS.includes(message.target.field) || APP_FIELD.test(message.target.field))
          ? { id: message.target.id, field: message.target.field } : null;
        report();
        break;
      case "tokens":
        tokens(message.vars, message.attributes, message.grid);
        break;
      case "frame":
        styleFrame(message);
        break;
      case "text":
        if (valid(message.id)) patchText(message.id, message.field, message.value);
        break;
      case "arrange":
        if (valid(message.region)) arrange(message.region, message.order);
        break;
      case "render":
        // Acknowledged once it landed or failed (a failure also says render-failed).
        asynchronous(message, () => render(message.body, revision));
        return;
      case "paint":
        if (message.theme && typeof message.theme === "object") asynchronous(message, () => paint(message.theme, revision));
        return;
    }
    ack(message.seq);
  });
  // A press of the merchant's own in the page: what stands open is his now.
  document.addEventListener("pointerdown", () => { opened = null; }, true);
  document.addEventListener("pointerover", (event) => {
    if (!connected || !inspector) return;
    const element = owner(event.target);
    const id = element ? valid(element.getAttribute(MARK)) : null;
    if (id !== hovered) {
      hovered = id;
      post({ type: "hover", id });
    }
  }, true);
  document.documentElement.addEventListener("pointerleave", () => {
    if (hovered === null) return;
    hovered = null;
    post({ type: "hover", id: null });
  });
  // With the inspector on, a click selects its part and does nothing else.
  document.addEventListener("click", (event) => {
    if (!connected || !inspector || showing) return;
    const element = owner(event.target);
    const id = element && valid(element.getAttribute(MARK));
    if (!id) return;
    event.preventDefault();
    event.stopPropagation();
    const field = fieldAt(event.target, element);
    selectedField = field ? { id, field } : null;
    post({ type: "select", id, ...(field ? { field } : {}) });
    report();
  }, true);
  document.addEventListener("dblclick", (event) => {
    if (!connected || !inspector) return;
    const element = owner(event.target);
    const id = element && valid(element.getAttribute(MARK));
    const field = id && fieldAt(event.target, element);
    const target = field && fieldElement(id, field);
    if (!target || target.closest("[hidden]")) return;
    const rect = box(target);
    if (rect.width <= 0 || rect.height <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    // The first gesture must not wait for the queued selection layout.
    post({ type: "edit-text", id, field, rect: [rect.left, rect.top, rect.width, rect.height] });
  }, true);
  document.addEventListener("submit", (event) => {
    if (connected && inspector) event.preventDefault();
  }, true);
  // The editor's shortcuts work while the frame has focus.
  document.addEventListener("keydown", (event) => {
    if (!connected) return;
    const target = event.target;
    if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const mod = event.ctrlKey || event.metaKey;
    // Without the inspector the page keeps its own keys; only shortcuts with Ctrl or Cmd reach the editor.
    if (!KEYS.includes(key) || (!mod && (!inspector || (key.length === 1 && key !== "\\\\")))) return;
    if (key === "Enter" && !selectedField) return;
    event.preventDefault();
    post({ type: "key", key, mod, shift: event.shiftKey, alt: event.altKey });
  }, true);
  window.addEventListener("scroll", report, { passive: true });
  window.addEventListener("resize", report);
  // A photo that arrives (the next slide's) may carry words to measure.
  document.addEventListener("load", report, true);
  post({ type: "hello", path: location.pathname, shows: SHOWS });
})();`;

/** The bridge element's attributes: the dashboard's origin, and the draft or published version the page is drawn from. */
export function themePreviewBridgeAttributes(dashboardOrigin: string, preview: { token: string; revision: number }): Record<string, string> {
  return { "data-dashboard": dashboardOrigin, "data-kind": preview.token.startsWith("tpv_V") ? "version" : "draft", "data-revision": String(preview.revision) };
}

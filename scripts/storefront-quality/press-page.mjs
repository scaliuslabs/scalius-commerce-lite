// What `--press` runs inside the page: it finds every control, watches the
// screen frame by frame around a press, and says what a buyer saw. Installed
// before the page's own scripts (Playwright serialises `installPress`: keep it
// self-contained). press.mjs presses; the rules and their sentences are here,
// their known pages in press-cases.mjs.

/** Every rule, the costliest for a buyer first. */
export const PRESS_RULES = {
  "dead-press": "A press does nothing.",
  "page-scrolled": "A press takes the page away from under the buyer.",
  "contradiction": "Two places on one page say different things.",
  "not-chosen": "What the buyer chose does not show as chosen.",
  "forgotten": "A choice, or the buyer's place, is lost after back, forward or reload.",
  "script-error": "A press ends in a script error.",
  "control-covered": "Something lies over a control.",
  "answer-hidden": "The answer to a press is out of sight or covered.",
  "control-moved": "The pressed control moves away from under the finger.",
  "photo-blinks": "A photo disappears before the next one is there.",
  "content-blinks": "The words disappear before the new ones are there.",
  "page-shifts": "A choice pushes the parts around it.",
  "late-shift": "The page still moves half a second after the press.",
  "slow-answer": "Nothing visible answers a press in time.",
  "slow-done": "What was asked takes too long, though the answer is at hand.",
  "swipe-ignored": "A swipe does not move what lies under the finger.",
  "rest-moves-badly": "What moves under a resting pointer jumps, runs on after it has left, or ignores reduced motion.",
  "rest-only": "What a resting pointer shows cannot be reached by a finger or the keyboard.",
  "focus-astray": "The keyboard's place is lost: behind a dialog, under a bar, or not returned.",
  "escape-ignored": "Escape does not close what is open.",
  "said-twice": "The bar repeats the price and button that stand in view.",
  "no-name": "A control has no name for a screen reader.",
  "field-zooms": "A field's letters are so small that iPhones zoom the page.",
};

export function installPress(limits) {
  if (window.__press) return;
  const P = (window.__press = { controls: [], errors: [] });
  const CONTROL = "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox]";
  const DIALOG = "dialog[open],[role=dialog],[role=alertdialog],[popover]:popover-open";
  const now = () => performance.now();
  const clean = (text) => (text ?? "").replace(/\s+/g, " ").trim();
  const H = () => window.innerHeight;
  const W = () => document.documentElement.clientWidth;

  // ── Naming ──
  /** Where the element is written (the gallery marks its elements), else its own class or part. */
  const origin = (el) => {
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 6; depth += 1, node = node.parentElement) {
      const file = node.getAttribute("data-astro-source-file");
      if (file) return `${file.replace(/^.*?(apps|packages|plugins)\//, "$1/")}:${(node.getAttribute("data-astro-source-loc") ?? "").split(":")[0]}`;
      const own = [...node.classList].find((name) => /^(?:noor|pc|cart|order|checkout|account|catalog|product|filter|mobile|footer|header|buy|sx)-/.test(name));
      const part = node.getAttributeNames().find((name) => /^data-(?:sx-buy|buy-part|buy-field-part|part|slot|gallery-step|sticky-buy-action|theme-component)$/.test(name));
      if (part) return `[${part}${node.getAttribute(part) ? `="${node.getAttribute(part)}"` : ""}]`;
      if (own && depth < 4) return `.${own}`;
      if (node.id && depth < 3 && !/\d{3}/.test(node.id)) return `#${node.id}`;
    }
    return el.tagName.toLowerCase() + (el.classList.length ? `.${[...el.classList].filter((name) => !/[:[]/.test(name)).slice(0, 3).join(".")}` : "");
  };
  const nameOf = (el) => {
    const by = clean((el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
    if (by) return by;
    const said = clean(el.getAttribute("aria-label"));
    if (said) return said;
    const label = clean([...(el.labels ?? [])].map((each) => each.textContent).join(" "));
    if (label) return label;
    if (el.matches("input[type=submit],input[type=button]") && el.value) return clean(el.value);
    if (!el.matches("input,select,textarea")) {
      const text = clean([...el.childNodes].map(function read(node) {
        if (node.nodeType === 3) return node.textContent;
        if (node.nodeType !== 1 || node.getAttribute("aria-hidden") === "true" || node.hidden) return "";
        return clean(node.getAttribute("aria-label")) || clean(node.getAttribute("alt")) || (node.tagName === "svg" ? clean(node.querySelector("title")?.textContent) : [...node.childNodes].map(read).join(" "));
      }).join(" "));
      if (text) return text;
    }
    return clean(el.getAttribute("title")) || clean(el.getAttribute("placeholder"));
  };
  const words = (el) => clean(nameOf(el) || el.textContent).slice(0, 48);

  // ── What is visible ──
  const boxOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const shown = (el) => el.isConnected && el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: false }) && !el.closest("[inert],[aria-hidden=true]");
  /** What a finger presses: the control, or the label of one that is drawn by its label. */
  const targetOf = (el) => {
    const r = el.getBoundingClientRect();
    if (el.matches("input[type=radio],input[type=checkbox],input[type=file]")) {
      const label = [...(el.labels ?? [])].find((each) => { const box = each.getBoundingClientRect(); return box.width > 8 && box.height > 8; });
      if (label && (r.width < 12 || r.height < 12 || Number(getComputedStyle(el).opacity) === 0 || label.contains(el))) return label;
    }
    return el;
  };
  /** The dialog, sheet or menu in front of the page, or null. */
  const front = () => [...document.querySelectorAll(DIALOG)].findLast((el) => { const r = el.getBoundingClientRect(); return shown(el) && r.width > 40 && r.height > 40 && r.right > 8 && r.left < W() - 8 && r.bottom > 8 && r.top < H() - 8; }) ?? null;
  /** What lies over the middle of a control: null when the control itself. */
  const over = (el, box = boxOf(el)) => {
    const x = Math.min(W() - 1, Math.max(0, box.x + box.w / 2)), y = Math.min(H() - 1, Math.max(0, box.y + box.h / 2));
    const hit = document.elementFromPoint(x, y);
    if (!hit || el.contains(hit) || hit.contains(el) || [...(el.labels ?? [])].some((label) => label.contains(hit))) return null;
    // A stretched link lies over its card on purpose: both do the same.
    const link = hit.closest("a[href]");
    if (link && el.closest("a[href]")?.getAttribute("href") === link.getAttribute("href")) return null;
    return hit;
  };

  // ── The controls of the page (or of the dialog in front) ──
  const CORE = "[data-sx-product-summary],[data-product-gallery],[data-sticky-buy],[data-buy-part],[data-sx-buy-part],[data-sx-buy-form]";
  const kindOf = (el) => {
    const type = el.getAttribute("type");
    const role = el.getAttribute("role");
    if (el.matches("select")) return "select";
    if (el.matches("textarea") || (el.matches("input") && !/^(?:radio|checkbox|submit|button|file|range|reset|image)$/.test(type ?? "text"))) return "field";
    if (el.matches("input[type=file],input[type=range]")) return "other";
    if (el.matches("input[type=radio]") || role === "radio" || role === "option") return "choice";
    if (el.matches("input[type=checkbox]") || role === "switch" || role === "checkbox") return "toggle";
    if (role === "tab") return "tab";
    if (el.matches("summary") || el.hasAttribute("aria-expanded") || el.hasAttribute("aria-haspopup") || el.hasAttribute("popovertarget")) return "opens";
    // Several pressed-or-not buttons side by side are one choice; one alone is a switch.
    if (el.matches('[data-sx-buy="option"]')) return "choice";
    if (el.hasAttribute("aria-pressed")) return el.parentElement?.querySelectorAll(":scope > [aria-pressed], :scope > * > [aria-pressed]").length > 1 ? "choice" : "toggle";
    if (el.matches("a[href]")) {
      const url = new URL(el.href, location.href);
      if (!/^https?:$/.test(url.protocol) || url.origin !== location.origin || el.target === "_blank" || el.hasAttribute("download")) return "away";
      if (url.hash && url.pathname === location.pathname) return "anchor";
      return "link";
    }
    if (el.matches("button[type=submit],input[type=submit]") && el.form) return "submit";
    return "button";
  };
  const chosenOf = (el) => (el.matches("input[type=radio],input[type=checkbox]") ? el.checked : el.getAttribute("aria-pressed") ?? el.getAttribute("aria-checked") ?? el.getAttribute("aria-selected") ?? el.getAttribute("aria-current")) ?? null;
  const isChosen = (el) => { const value = chosenOf(el); return value === true || (typeof value === "string" && value !== "false"); };

  /** Every control a buyer can use now, each with what tells it from the next. */
  P.collect = () => {
    const scope = front();
    P.controls = [];
    const seen = new Map();
    const rows = [];
    for (const el of (scope ?? document).querySelectorAll(CONTROL)) {
      const target = targetOf(el);
      if (!shown(target) && !(target !== el && shown(target))) continue;
      const box = boxOf(target);
      if (box.w < 2 || box.h < 2 || box.x + box.w <= 0 || box.x >= W() && !scrollerOf(el)) continue;
      const kind = kindOf(el);
      const at = origin(el);
      const group = `${at}|${kind}`;
      const nth = seen.get(group) ?? 0;
      seen.set(group, nth + 1);
      rows.push({
        i: P.controls.push(el) - 1, at, kind, group, nth, name: words(el), core: Boolean(el.closest(CORE)), chosen: isChosen(el),
        disabled: el.matches(":disabled,[aria-disabled=true]"), set: el.getAttribute("name") ?? el.closest("fieldset,[role=radiogroup],[role=tablist]")?.getAttribute("data-option-definition-id") ?? "",
        part: el.closest("header") ? "header" : el.closest("footer") ? "footer" : "main", href: el.getAttribute("href"), type: el.getAttribute("role") === "option" ? "option" : el.getAttribute("type"), combo: el.getAttribute("role") === "combobox" && el.matches("input"), y: box.y + scrollY,
        value: el.getAttribute("data-option-value-id") ?? null, availability: el.getAttribute("data-option-availability"),
      });
    }
    return { rows, dialog: Boolean(scope) };
  };
  /** Finds a control again after the page was drawn anew. */
  P.find = ({ at, kind, nth, name }) => {
    const { rows } = P.collect();
    const like = rows.filter((row) => row.at === at && row.kind === kind);
    return (like.find((row) => row.nth === nth && row.name === name) ?? like.find((row) => row.name === name) ?? like.find((row) => row.nth === nth))?.i ?? -1;
  };
  /** The control of a use: the one at its index while that is still it, else the one like it. */
  P.resolve = ({ key, i }) => {
    const el = P.controls[i];
    return el?.isConnected && origin(el) === key.at && words(el) === key.name && (key.kind === "swipe" || kindOf(el) === key.kind) ? i : P.find(key);
  };
  P.nameless = () => {
    const findings = new Map();
    for (const el of document.querySelectorAll(CONTROL)) if (shown(targetOf(el)) && targetOf(el).getBoundingClientRect().width > 1 && !nameOf(el) && !findings.has(origin(el))) findings.set(origin(el), { rule: "no-name", at: origin(el), what: el.tagName.toLowerCase(), message: `A ${el.getAttribute("role") ?? el.tagName.toLowerCase()} has no name.`, box: boxOf(targetOf(el)) });
    return [...findings.values()];
  };
  P.smallFields = () => {
    const findings = new Map();
    for (const el of document.querySelectorAll("input:not([type=hidden],[type=radio],[type=checkbox],[type=file],[type=range],[type=submit],[type=button]),select,textarea")) {
      const size = Number.parseFloat(getComputedStyle(el).fontSize);
      if (shown(el) && size < limits.fieldText && !findings.has(origin(el))) findings.set(origin(el), { rule: "field-zooms", at: origin(el), what: words(el), message: `The field's letters are ${size} px (at least ${limits.fieldText}).`, box: boxOf(el) });
    }
    return [...findings.values()];
  };

  const scrollerOf = (el) => {
    for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth + 8 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return node;
      if (node.scrollHeight > node.clientHeight + 8 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
    }
    return null;
  };
  const frames = (count) => new Promise((done) => { const step = () => (count-- > 0 ? requestAnimationFrame(step) : done()); step(); });

  /** Brings a control where a buyer would have scrolled it (a share of the screen's height) and says where to press. */
  P.place = async (i, share, again = 3) => {
    const el = P.controls[i];
    if (!el?.isConnected) return null;
    const target = targetOf(el);
    let box = boxOf(target);
    const strip = scrollerOf(target);
    if (strip) {
      const s = strip.getBoundingClientRect();
      if (box.x < s.left || box.x + box.w > s.right) strip.scrollBy({ left: box.x - s.left - (s.width - box.w) / 2, behavior: "instant" });
      if (box.y < s.top || box.y + box.h > s.bottom) strip.scrollBy({ top: box.y - s.top - (s.height - box.h) / 2, behavior: "instant" });
      box = boxOf(target);
    }
    const fixed = (() => { for (let node = target; node && node !== document.body; node = node.parentElement) if (getComputedStyle(node).position === "fixed") return true; return false; })();
    if (!fixed && !front()?.contains(target)) window.scrollTo({ top: scrollY + box.y + box.h / 2 - H() * share, behavior: "instant" });
    // Sticky bars come and go with the scrolling, more of a list may arrive: until it stands.
    for (let turn = 0; turn < 12; turn += 1) {
      await frames(2);
      const moving = document.getAnimations().some((each) => each.playState === "running" && Number.isFinite(each.effect?.getComputedTiming().endTime));
      const next = boxOf(target);
      const still_ = Math.abs(next.y - box.y) < 0.5 && Math.abs(next.x - box.x) < 0.5;
      box = next;
      if (turn >= 1 && still_ && !moving) break;
    }
    const middle = box.y + box.h / 2;
    if (!fixed && (middle < 0 || middle > H())) return again > 0 ? P.place(i, share, again - 1) : { box, runs: true };
    const cover = over(target, box);
    return { box, x: Math.round(Math.min(W() - 2, Math.max(1, box.x + box.w / 2))), y: Math.round(Math.min(H() - 2, Math.max(1, box.y + box.h / 2))), cover: cover ? { at: origin(cover), what: words(cover) } : null, fixed };
  };

  // ── The screen, frame by frame ──
  const restless = new WeakSet();
  const isRestless = (el) => { for (let node = el; node && node !== document.body; node = node.parentElement) if (restless.has(node)) return true; return false; };
  /** What an element says and how it looks: words and states apart from colours, which a finger's touch changes for a moment. */
  const read = (el) => {
    const style = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    let text = "";
    for (const node of el.childNodes) if (node.nodeType === 3) text += node.textContent;
    const image = el.tagName === "IMG";
    return {
      what: `${clean(text)}|${image ? el.currentSrc : ""}|${el.value ?? ""}|${chosenOf(el) ?? ""}|${el.getAttribute("aria-expanded") ?? ""}|${el.disabled ? "off" : ""}|${el.getAttribute("aria-invalid") ?? ""}`,
      letters: clean(text).length,
      paint: `${style.color}|${style.backgroundColor}|${style.borderTopColor}|${style.boxShadow}|${style.textDecorationLine}|${Math.round(Number(style.opacity) * 10)}|${style.visibility}`,
      x: r.left, y: r.top, w: r.width, h: r.height, image, loaded: image ? el.complete && el.naturalWidth > 0 && Number(style.opacity) > 0.3 : true,
    };
  };
  /** The parts on the screen: words, controls, photos. */
  const parts = () => {
    const list = new Set();
    const walk = (el) => {
      if (list.size >= 420 || /^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(el.tagName)) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && (r.bottom < -160 || r.top > H() + 160)) return;
      // Not drawn: hidden, seen through, or folded away in a closed <details>.
      if (!el.checkVisibility({ opacityProperty: true })) return;
      const style = getComputedStyle(el);
      if (style.visibility === "visible" && r.width > 1 && r.height > 1 && (el.matches(CONTROL) || /^(?:IMG|VIDEO|HR)$/.test(el.tagName) || [...el.childNodes].some((node) => node.nodeType === 3 && /\S/.test(node.textContent)))) list.add(el);
      if (el.tagName !== "svg") for (const child of el.children) walk(child);
    };
    walk(document.body);
    return list;
  };

  /** The boxes around them: a list that fades while it loads answers too, though none of its words changes. */
  const ground = (el) => { const style = getComputedStyle(el); return `${Math.round(Number(style.opacity) * 10)}|${style.backgroundColor}|${style.visibility}`; };
  const grounds = (list) => {
    const boxes = new Map();
    for (const part of list) for (let node = part.parentElement; node && node !== document.documentElement && !boxes.has(node); node = node.parentElement) boxes.set(node, ground(node));
    return boxes;
  };

  let rec = null;
  let dirty = false;
  const observer = new MutationObserver(() => { dirty = true; });
  const begin = (el) => {
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden", "style", "open", "aria-hidden", "inert", "data-state"] });
    dirty = false;
    const first = new Map([...parts()].map((part) => [part, read(part)]));
    rec = {
      // The bar's "Choose options" takes the buyer to them; its words change on the way.
      leads: Boolean(el?.matches("[data-sticky-buy-action]")) && clean(el.textContent) === clean(el.dataset.chooseLabel),
      el, target: el ? targetOf(el) : null, grounds: grounds(first.keys()), stirred: 0, first, last: new Map(first), events: [], frames: [], t0: null, click: null, y0: scrollY, high: document.documentElement.scrollHeight,
      chosen: el ? isChosen(el) : null, active: document.activeElement, front: front(), collected: now(), shifts: [], strips: new Map([...document.querySelectorAll("*")].filter((each) => each.scrollLeft > 0 || each.scrollTop > 0).map((each) => [each, each.scrollLeft + each.scrollTop])),
      photos: [...first].filter(([, state]) => state.image && state.loaded && state.w >= 96 && state.h >= 96).map(([img, state]) => ({ img, x: state.x + state.w / 2, y: state.y + state.h / 2, w: state.w, h: state.h, gaps: [] })),
      box: el ? boxOf(targetOf(el)) : null,
    };
    rec.raf = requestAnimationFrame(tick);
  };
  const sample = (t) => {
    if (dirty) rec.stirred = t;
    if (t - rec.stirred < 320) for (const [box, was] of rec.grounds) {
      const is = box.isConnected ? ground(box) : was;
      if (is !== was) { rec.grounds.set(box, is); rec.events.push({ t, el: box, kind: "ground" }); }
    }
    if (dirty && t - rec.collected > 40) {
      dirty = false;
      rec.collected = t;
      const current = parts();
      for (const part of current) if (!rec.last.get(part)) { const state = read(part); rec.last.set(part, state); rec.events.push({ t, el: part, kind: "new" }); }
      for (const [part, state] of rec.last) if (state && !current.has(part) && !(part.isConnected && part.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) { rec.last.set(part, null); rec.events.push({ t, el: part, kind: "gone" }); }
    }
    let letters = 0;
    const images = [];
    for (const [part, before] of rec.last) {
      if (!before || !part.isConnected) continue;
      const state = read(part);
      if (state.y < H() && state.y + state.h > 0) { letters += state.letters; if (state.image && state.loaded) images.push(state); }
      if (state.what !== before.what) rec.events.push({ t, el: part, kind: "what", from: before.what });
      if (state.paint !== before.paint) rec.events.push({ t, el: part, kind: "paint" });
      if (state.image && state.loaded !== before.loaded) rec.events.push({ t, el: part, kind: "photo" });
      if (Math.abs(state.x - before.x) > 0.5 || Math.abs(state.y - before.y) > 0.5) rec.events.push({ t, el: part, kind: "move", dy: state.y - before.y });
      rec.last.set(part, state);
    }
    // Each photo's place, wherever it has moved with the page: is a loaded photo still drawn there?
    for (const photo of rec.photos) {
      const place = photo.img.isConnected ? photo.img.getBoundingClientRect() : null;
      const [x, y] = place && place.width > 0 ? [place.left + place.width / 2, place.top + place.height / 2] : [photo.x, photo.y + (rec.y0 - scrollY)];
      if (y < 0 || y > H()) continue;
      if (!images.some((image) => image.w >= photo.w * 0.4 && x >= image.x && x <= image.x + image.w && y >= image.y && y <= image.y + image.h)) photo.gaps.push(t);
      photo.end = t;
    }
    const box = rec.target?.isConnected ? boxOf(rec.target) : null;
    rec.frames.push({ t, y: scrollY, letters, box: box && box.w > 0 ? box : null });
  };
  const tick = (t) => {
    if (!rec) return;
    sample(now());
    rec.raf = requestAnimationFrame(tick);
  };
  for (const type of ["pointerdown", "click", "keydown", "touchmove"]) window.addEventListener(type, (event) => {
    if (!rec || !event.isTrusted) return;
    rec.t0 ??= now();
    if (type === "click") rec.click ??= now();
  }, { capture: true, passive: true });
  // A native list is answered without a trusted press.
  window.addEventListener("mousemove", (event) => { if (rec?.rests && event.isTrusted) { rec.t0 ??= now(); rec.click ??= now(); } }, { capture: true, passive: true });
  window.addEventListener("change", (event) => { if (rec && event.target === rec.el) { rec.t0 ??= now(); rec.click ??= now(); } }, true);
  window.addEventListener("error", (event) => { if (event.message) P.errors.push(event.message); });
  try { new PerformanceObserver((list) => { for (const entry of list.getEntries()) if (rec) rec.shifts.push({ t: entry.startTime, value: entry.value }); }).observe({ type: "layout-shift" }); } catch { /* no layout shifts here */ }

  /** Watches the page with nobody touching it: what moves now moves by itself (a countdown, a slideshow). */
  P.rest = async (ms) => {
    begin(null);
    await new Promise((done) => setTimeout(done, ms));
    // What only arrives late (a photo, a list) is not restless: what still changes at the end is, and what keeps moving.
    const moves = new Map();
    for (const { el, kind, t } of rec.events) {
      if (kind === "move") moves.set(el, (moves.get(el) ?? 0) + 1);
      else if (["what", "paint"].includes(kind) && t > now() - ms * 0.6) restless.add(el);
    }
    for (const [el, count] of moves) if (count > 8) restless.add(el);
    cancelAnimationFrame(rec.raf);
    rec = null;
  };
  /** Before a press: from now on every frame is kept. */
  P.start = (i, how) => { begin(P.controls[i]); rec.rests = how === "rest"; };
  /** After it: once the page is quiet, what the buyer saw. `asked` says how it was pressed. */
  P.done = async (asked) => {
    const began = now();
    for (;;) {
      await new Promise((done) => setTimeout(done, 40));
      if (!rec) return null;
      // On its way to another page: what follows is that page's.
      if (P.leaving) { P.drop(); P.leaving = false; return { leaving: true, findings: [] }; }
      const from = rec.t0 ?? began;
      const last = rec.events.findLast((event) => !isRestless(event.el))?.t ?? 0;
      // No answer yet: a slow one is slow, not missing.
      if (last < from && Math.abs(scrollY - rec.y0) < 1 && asked.how === "press" && !rec.chosen && now() - from < 2200) continue;
      if (now() - from > limits.settled + 130 && now() - last > 220 || now() - from > 3000) break;
    }
    sample(now());
    cancelAnimationFrame(rec.raf);
    const outcome = judge(rec, asked);
    rec = null;
    return outcome;
  };
  P.drop = () => { if (rec) cancelAnimationFrame(rec.raf); rec = null; };

  const median = (values) => (values.length ? values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] : 0);
  function judge(record, asked) {
    const { el, target, first, last } = record;
    const findings = [];
    const kind = kindOf(el);
    const t0 = record.t0 ?? record.frames[0].t;
    const pressed = record.click ?? t0;
    const ms = (t) => Math.max(0, Math.round(t - pressed));
    const say = (rule, message, t = record.frames.at(-1).t, on = el, box = null) => findings.push({ rule, at: origin(on), what: words(on), message, t: ms(t), box: box ?? (on === el ? record.box : boxOf(on)) });
    const mine = (part) => target.contains(part) || el.contains(part) || part.contains(target);
    const inFront = front();
    const opened = inFront && inFront !== record.front ? inFront : null;
    const closed = record.front && !shown(record.front);

    // What changed for good, without what moves by itself and what only a finger's touch coloured.
    const events = record.events.filter((event) => {
      if (event.t < t0 - 1 || isRestless(event.el)) return false;
      if (event.kind === "paint" && first.get(event.el) && last.get(event.el) && first.get(event.el).paint === last.get(event.el).paint) return false;
      return true;
    });
    const seen = [...first].filter(([part, state]) => state.y < H() && state.y + state.h > 0 && last.get(part) && !isRestless(part));
    // The page went when most of what stood in it went the same way (a page locked behind a dialog only seems to scroll).
    const inPage = seen.filter(([part]) => { for (let node = part; node && node !== document.body; node = node.parentElement) if (/fixed|sticky/.test(getComputedStyle(node).position)) return false; return true; });
    const slid = record.frames.map((frame) => frame.y - record.y0);
    const gone = inPage.length > 0 ? -median(inPage.map(([part, state]) => last.get(part).y - state.y)) : scrollY - record.y0;
    const far = Math.abs(gone) > limits.page ? gone : slid.reduce((most, each) => (Math.abs(each) > Math.abs(most) && !opened && !closed ? each : most), 0);
    const firstMove = record.frames.find((frame) => Math.abs(frame.y - record.y0) > 1)?.t;
    const scrolled = Math.abs(far) > limits.page && Math.abs(record.frames.reduce((most, frame) => Math.max(most, Math.abs(frame.y - record.y0)), 0)) > limits.page;
    const answers = [...events.map((event) => event.t), ...(firstMove ? [firstMove] : []), ...(document.activeElement !== record.active && document.activeElement !== el && document.activeElement !== document.body ? [record.frames.at(-1).t] : [])];
    const answer = answers.length ? Math.min(...answers) : null;
    // A photo takes its time on the line, and what the shop suggests besides may come later.
    const done = events.filter((event) => !["move", "paint", "ground", "photo"].includes(event.kind) && !last.get(event.el)?.image && !event.el.querySelector?.("img") && !event.el.closest(limits.later)).reduce((latest, event) => Math.max(latest, event.t), pressed);

    // Messages and refused fields: what a press that cannot go through answers with.
    const told = [...document.querySelectorAll("[role=alert],[role=status],[aria-live],[aria-invalid=true]")].filter((each) => shown(each) && boxOf(each).h > 4 && (each.matches("[aria-invalid=true]") || clean(each.textContent)) && record.events.some((event) => event.t >= t0 && ["new", "what"].includes(event.kind) && (event.el === each || each.contains(event.el)) && first.get(event.el)?.what !== last.get(event.el)?.what));
    const refused = [...document.querySelectorAll("[aria-invalid=true],[role=alert]")].filter((each) => shown(each) && (each.matches("[aria-invalid=true]") || clean(each.textContent)));

    const asksToScroll = kind === "anchor" || (kind === "field" || kind === "select") || record.leads || (refused.length > 0 && /submit|button/.test(kind))
      || /top/i.test(`${el.getAttribute("href") ?? ""} ${[...el.getAttributeNames()].join(" ")}`);
    // A page that has become shorter than where the buyer stood can only move up.
    const shorter = document.documentElement.scrollHeight < record.high - 1 && scrollY + H() >= document.documentElement.scrollHeight - 2;
    if (scrolled && !asksToScroll && !shorter) say("page-scrolled", `The page moves ${Math.round(Math.abs(far))} px ${far > 0 ? "down" : "up"} (at ${ms(firstMove ?? t0)} ms).`, firstMove);

    if (!["field", "select"].includes(kind) && !(record.chosen && kind === "choice") && asked.how !== "rest") {
      if (answer === null) { if (!(kind === "tab" && record.chosen) && !el.matches("[aria-current]:not([aria-current=false])")) say("dead-press", "Nothing on the screen changes.", pressed); }
      else if (answer - pressed > limits.answer) say("slow-answer", `The first visible answer comes after ${ms(answer)} ms (at most ${limits.answer}).`, answer);
      if (done - pressed > limits.done) {
        const late = events.findLast((event) => event.t === done);
        say("slow-done", `The screen is complete after ${ms(done)} ms (at most ${limits.done}); last comes "${words(late.el)}".`, done, el);
        findings.at(-1).why = origin(late.el);
      }
    }

    // The control under the finger.
    const strips = [...record.strips].some(([strip, was]) => strip.contains(target) && Math.abs(strip.scrollLeft + strip.scrollTop - was) > 1) || Boolean(scrollerOf(target) && scrollerOf(target) !== front() && record.events.some((event) => event.kind === "move" && event.el !== target && scrollerOf(target)?.contains(event.el)));
    // "Read more" and "Load more" go down with what they brought: more of what already stood there, or of their own text.
    const fresh = events.filter((event) => event.kind === "new").map((event) => event.el);
    const kin = new Set(seen.map(([part]) => origin(part)));
    const more = (el.hasAttribute("aria-expanded") && ["opens", "toggle"].includes(kind)) || (fresh.length > 2 && fresh.filter((part) => kin.has(origin(part))).length > fresh.length / 2);
    if (!scrolled && !opened && !closed && !strips && !more && shown(target) && record.box) {
      const away = record.frames.filter((frame) => frame.box).map((frame) => ({ t: frame.t, dx: frame.box.x + frame.box.w / 2 - record.box.x - record.box.w / 2, dy: frame.box.y + frame.box.h / 2 - record.box.y - record.box.h / 2 }))
        .filter(({ dx, dy, t }) => t > t0 && Math.max(Math.abs(dx), Math.abs(dy)) > limits.control);
      const own = last.get(el) && first.get(el) && first.get(el).what.split("|")[0] !== last.get(el).what.split("|")[0];
      if (away.length > 1 && !(own && away.every(({ dy }) => Math.abs(dy) <= limits.control))) {
        const worst = away.reduce((a, b) => (Math.hypot(b.dx, b.dy) > Math.hypot(a.dx, a.dy) ? b : a));
        say("control-moved", `It moves ${Math.round(Math.abs(worst.dy) > Math.abs(worst.dx) ? Math.abs(worst.dy) : Math.abs(worst.dx))} px ${Math.abs(worst.dy) > Math.abs(worst.dx) ? (worst.dy > 0 ? "down" : "up") : "sideways"}.`, worst.t);
      }
    }

    // What stands around it.
    // Photos in another order are the answer to a choice, not a push.
    const steady = seen.filter(([part, state]) => !state.image && !part.querySelector("img") && !mine(part) && !record.front?.contains(part) && !inFront?.contains(part) && !(scrollerOf(part) && scrollerOf(part) !== scrollerOf(target)));
    const pushed = steady.map(([part, state]) => ({ part, state, dy: last.get(part).y - state.y + (scrolled ? gone : 0) })).filter(({ dy }) => Math.abs(dy) > limits.around);
    const reveals = events.some((event) => ["new", "gone"].includes(event.kind) && event.el.matches("input,select,textarea,iframe,[data-buyer-input]"));
    if (pushed.length > 0 && !opened && !closed && !scrolled && !reveals && (asked.how === "rest" || ["choice", "toggle"].includes(kind) || /^(?:add|buy)$/.test(el.getAttribute("data-sx-buy") ?? "") || /decrease|increase/.test(el.getAttribute("data-buy-field-part") ?? ""))) {
      const top = pushed.reduce((a, b) => (b.state.y < a.state.y ? b : a));
      const cause = events.filter((event) => ["new", "gone", "what"].includes(event.kind) && !event.el.contains(top.part)).map((event) => event.el).filter((each) => boxOf(each).y <= top.state.y + 4).at(-1);
      const by = pushed.reduce((most, each) => (Math.abs(each.dy) > Math.abs(most) ? each.dy : most), 0);
      say("page-shifts", `${pushed.length} parts below move ${Math.round(Math.abs(by))} px ${by > 0 ? "down" : "up"}, first "${words(top.part)}"${cause ? `, pushed by "${words(cause)}"` : ""}.`, record.events.find((event) => event.el === top.part && event.kind === "move")?.t);
      if (cause) findings.at(-1).why = origin(cause);
    }
    const late = events.filter((event) => event.kind === "move" && event.t - pressed > limits.settled && Math.abs(event.dy) > limits.around && first.has(event.el) && !opened?.contains(event.el) && !record.frames.some((frame, index, all) => index > 0 && Math.abs(frame.t - event.t) < 20 && Math.abs(frame.y - all[index - 1].y) > 1) && !scrollerOf(event.el));
    if (late.length > 1 && !opened && !closed) say("late-shift", `${new Set(late.map((event) => event.el)).size} parts still move ${ms(late[0].t)} ms after the press, first "${words(late[0].el)}".`, late[0].t);

    // Photos and words that go before the next ones come.
    if (!opened && !closed) {
      for (const photo of record.photos) {
        if (photo.gaps.length === 0 || photo.end === undefined || photo.gaps.at(-1) === photo.end && !photo.img.isConnected) continue;
        const blank = photo.gaps.at(-1) - photo.gaps[0] + 16;
        if (photo.gaps[0] < t0 || isRestless(photo.img) || (!photo.img.isConnected && !photo.gaps.length)) continue;
        if (photo.gaps.at(-1) < photo.end) { say("photo-blinks", `The photo's place is empty for ${Math.round(blank)} ms.`, photo.gaps[0], el, null); findings.at(-1).photo = { x: photo.x, y: photo.y, w: photo.w, h: photo.h }; break; }
      }
      const ends = [record.frames[0].letters, record.frames.at(-1).letters];
      const least = Math.min(...ends);
      const empty = scrolled ? [] : record.frames.filter((frame) => frame.t > t0 && frame.letters < least * limits.words);
      if (least > 80 && empty.length > 1) say("content-blinks", `${Math.round((1 - Math.min(...empty.map((frame) => frame.letters)) / least) * 100)}% of the words on the screen are gone for ${Math.round(empty.at(-1).t - empty[0].t + 16)} ms.`, empty[0].t);
    }

    // The choice shows as chosen.
    if (kind === "choice" && el.isConnected && asked.how === "press" && !record.chosen) {
      const set = el.matches("input[type=radio]") ? [...document.querySelectorAll("input[type=radio]")].filter((each) => each.name === el.name && each.form === el.form) : [...(el.closest("fieldset,[role=radiogroup],[role=listbox],[data-sx-buy='option-values']") ?? el.parentElement).querySelectorAll("[aria-pressed],[role=radio],[role=option]")];
      if (!isChosen(el)) say("not-chosen", "After the press it is not marked as chosen.");
      else if (set.filter(isChosen).length > 1 && !el.closest("[aria-multiselectable=true]")) say("not-chosen", `${set.filter(isChosen).length} choices of one question are marked at once.`);
    }
    if (kind === "opens" && el.isConnected && el.hasAttribute("aria-controls") && shown(el)) {
      const panel = document.getElementById(el.getAttribute("aria-controls"));
      const open = el.getAttribute("aria-expanded") === "true";
      // A text cut to its first lines is closed though its beginning shows.
      const cut = panel && panel.scrollHeight > panel.clientHeight + 4;
      if (panel && el.hasAttribute("aria-expanded") && !cut && open !== (shown(panel) && boxOf(panel).h > 1)) say("not-chosen", `It says it is ${open ? "open" : "closed"} while what it opens is ${open ? "not" : "still"} there.`);
    }

    // The answer stands where the buyer looks.
    if (told.length > 0) {
      const there = told.map((each) => ({ each, box: boxOf(each) }));
      const loud = there.filter(({ each }) => each.matches("[role=alert],[aria-invalid=true]"));
      if (loud.length > 0 && !loud.some(({ box }) => box.y < H() - 4 && box.y + box.h > 4)) say("answer-hidden", `The message "${words(loud[0].each)}" stands ${loud[0].box.y < 0 ? "above" : "below"} the screen.`, undefined, loud[0].each);
      else for (const { each, box } of loud) {
        const cover = box.y < H() - 4 && box.y + box.h > 4 ? over(each, box) : null;
        if (cover && !each.contains(cover) && !inFront?.contains(each)) { say("answer-hidden", `The answer "${words(each)}" lies under "${words(cover)}".`, undefined, each); break; }
      }
    }
    return {
      findings: findings.concat(P.contradictions()), answer: answer === null ? null : ms(answer), done: ms(done), opened: Boolean(opened), dialog: Boolean(inFront), chosen: isChosen(el), kind,
      refused: refused.length, t0: performance.timeOrigin + pressed, frames: record.frames.filter((_, index, all) => index % Math.ceil(all.length / 40) === 0).map((frame) => ({ t: Math.round(frame.t - pressed), box: frame.box })),
      connected: el.isConnected && shown(target),
    };
  }
  window.addEventListener("beforeunload", () => { P.leaving = true; });

  // ── What the page says about itself ──
  const DIGITS = { "০": 0, "১": 1, "২": 2, "৩": 3, "৪": 4, "৫": 5, "৬": 6, "৭": 7, "৮": 8, "৯": 9, "٠": 0, "١": 1, "٢": 2, "٣": 3, "٤": 4, "٥": 5, "٦": 6, "٧": 7, "٨": 8, "٩": 9 };
  const latin = (text) => clean(text).replace(/[০-৯٠-٩]/g, (digit) => DIGITS[digit]);
  const amount = (text) => { const found = /[\d][\d,٬]*(?:[.٫]\d+)?/.exec(latin(text)); return found ? Number(found[0].replace(/[,٬]/g, "").replace("٫", ".")) : null; };
  const visible = (selector) => [...document.querySelectorAll(selector)].filter((el) => shown(el) && boxOf(el).h > 1);
  const whole = (el) => { const box = boxOf(el); return box.y >= 0 && box.y + box.h <= H() && !over(el, box); };
  /** The facts a buyer reads on the page: what is chosen, the price, the photo, how many, what is typed. */
  P.truth = () => {
    const chosen = {};
    for (const group of visible('[data-sx-buy="option-group"]')) {
      const select = group.querySelector('[data-sx-buy="option-select"]');
      const value = select ? select.selectedOptions[0]?.dataset.optionValue : [...group.querySelectorAll('[data-sx-buy="option"]')].find(isChosen)?.dataset.optionValue;
      chosen[group.getAttribute("data-option-definition-id") ?? Object.keys(chosen).length] = value ?? "";
    }
    const photo = visible("[data-mobile-main-image],[data-desktop-main-image]")[0] ?? visible('[data-product-gallery] img, [class*="product"] figure img').find((img) => boxOf(img).w > 200);
    const fields = Object.fromEntries(visible("input:not([type=hidden],[type=password],[type=file],[type=search]),select,textarea").filter((el) => (el.name || el.id) && !el.closest('[data-sx-buy="option-group"]')).map((el) => [`${el.id || el.name}${el.type === "radio" ? `:${el.value}` : ""}`, el.matches("[type=radio],[type=checkbox]") ? el.checked : el.value]));
    let lines = null;
    try { lines = Object.values(JSON.parse(localStorage.getItem("cart:v3") ?? "{}").items ?? {}).reduce((sum, line) => sum + (line.quantity ?? 0), 0); } catch { /* storage is off */ }
    return { chosen, price: latin(visible('[data-sx-buy="price"]')[0]?.textContent), photo: photo?.currentSrc ?? null, fields, lines, y: scrollY, query: location.search.replace(/[?&]__gallery_entry=[^&]*/, "") };
  };
  P.contradictions = () => {
    const findings = [];
    const say = (rule, el, message) => findings.push({ rule, at: origin(el), what: words(el), message, t: null, box: boxOf(el) });
    const truth = P.truth();
    const bar = visible("[data-sticky-buy]")[0];
    const price = visible('[data-sx-buy="price"]')[0];
    const add = visible('[data-sx-buy="add"]')[0];
    if (bar && !front()) {
      const barPrice = bar.querySelector("[data-sticky-buy-price]"), press = bar.querySelector("[data-sticky-buy-action]");
      if (price && barPrice && amount(price.textContent) !== amount(barPrice.textContent)) say("contradiction", barPrice, `The bar says "${clean(barPrice.textContent)}", the product "${clean(price.textContent)}".`);
      const picked = Object.values(truth.chosen);
      const inView = visible('[data-sx-buy="option"][aria-pressed="true"]').filter(whole);
      if (press && picked.length > 0 && picked.every(Boolean) && clean(press.textContent) === clean(press.dataset.chooseLabel) && inView.length > 0) say("contradiction", press, `The bar says "${clean(press.textContent)}" while "${picked.join(" / ")}" shows as chosen.`);
      if (price && add && whole(price) && whole(add)) say("said-twice", bar, "The bar stands on the screen together with the price and the buttons it repeats.");
      else if (price && whole(price) && barPrice && whole(barPrice)) say("said-twice", barPrice, `The price "${clean(price.textContent)}" stands on the screen twice.`);
    }
    const regular = visible('[data-sx-buy="regular-price"]')[0], less = visible('[data-sx-buy="discount"]')[0];
    if (price && regular && amount(regular.textContent) !== null && amount(regular.textContent) <= (amount(price.textContent) ?? 0)) say("contradiction", regular, `The old price "${clean(regular.textContent)}" is not above the price "${clean(price.textContent)}".`);
    if (price && regular && less && /%/.test(less.textContent)) {
      const [now_, was, share] = [amount(price.textContent), amount(regular.textContent), amount(less.textContent)];
      if (was > 0 && Math.abs((1 - now_ / was) * 100 - share) > 1.5) say("contradiction", less, `It says ${share}% off, the prices ${Math.round((1 - now_ / was) * 100)}%.`);
    }
    const stock = visible('[data-buy-part="stock"], [data-sx-buy="stock-badge"]')[0];
    const inStock = /^(?:in stock|স্টকে আছে|متوفر)/i.test(clean(stock?.textContent));
    if (stock && add && inStock && add.disabled && !document.querySelector('[data-sx-buy="blocked"]')) say("contradiction", add, `The button is off ("${clean(add.textContent)}") while the product says "${clean(stock.textContent)}".`);
    const badge = visible("#cart-count, [data-cart-count]")[0];
    if (badge && truth.lines !== null && amount(badge.textContent) !== null && amount(badge.textContent) !== truth.lines) say("contradiction", badge, `The cart's badge says ${clean(badge.textContent)}, the cart holds ${truth.lines}.`);
    // The thumbnail marked as current shows the photo on the stage.
    const stage = visible("[data-mobile-main-image],[data-desktop-main-image]")[0], thumb = visible('[data-gallery-thumbnail][aria-current="true"][data-media-kind="image"]')[0];
    const file = (url) => /media\/([^/.]+)/.exec(url ?? "")?.[1] ?? null;
    if (stage && thumb && file(stage.currentSrc) && file(thumb.dataset.mediaUrl) && stage.complete && file(stage.currentSrc) !== file(thumb.dataset.mediaUrl)) say("contradiction", thumb, `Photo "${file(thumb.dataset.mediaUrl)}" is marked, "${file(stage.currentSrc)}" is shown.`);
    // A swatch's chosen name stands beside the question.
    for (const group of visible('[data-sx-buy="option-group"]')) {
      const said = group.querySelector("[data-option-chosen]"), value = truth.chosen[group.getAttribute("data-option-definition-id")];
      if (said && shown(said) && value && clean(said.textContent).replace(/^[:：]\s*/, "") !== clean(value)) say("contradiction", said, `The question says "${clean(said.textContent)}", "${value}" is chosen.`);
    }
    return findings;
  };

  // ── Dialogs and the keyboard ──
  P.dialog = () => {
    const el = front();
    return el ? { at: origin(el), what: words(el), inside: el.contains(document.activeElement), modal: el.matches("dialog:modal,[aria-modal=true]"), box: boxOf(el) } : null;
  };
  /** Where the focus stands: on what, whether in sight and free. */
  P.focus = (i = -1) => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return null;
    const target = targetOf(el), box = boxOf(target);
    const inView = box.y < H() - 2 && box.y + box.h > 2;
    const cover = inView && box.w > 1 ? over(target, box) : null;
    return { at: origin(el), what: words(el), box, inView, tiny: box.w <= 1 || box.h <= 1, cover: cover ? words(cover) || origin(cover) : null, same: i >= 0 && (P.controls[i] === el || P.controls[i]?.contains(el)), y: box.y + scrollY, inFront: front()?.contains(el) ?? false };
  };

  // ── Swipes ──
  P.swipes = () => {
    const list = [];
    const seen = new Set();
    for (const el of document.querySelectorAll("*")) {
      if (el.scrollWidth <= el.clientWidth + 24 || !shown(el) || el === document.body || el === document.documentElement) continue;
      const box = boxOf(el);
      if (box.w < 120 || box.h < 24 || !/auto|scroll/.test(getComputedStyle(el).overflowX) || seen.has(origin(el))) continue;
      seen.add(origin(el));
      list.push({ i: P.controls.push(el) - 1, at: origin(el), what: words(el), way: "strip" });
    }
    const stage = visible("[data-mobile-swipe] [data-image-stage=mobile]")[0];
    if (stage) list.push({ i: P.controls.push(stage) - 1, at: origin(stage), what: words(stage), way: "photo" });
    return list;
  };
  // ── A resting pointer ──
  /** Where a buyer lets the pointer rest: the ends of a strip, a card, the photo, a menu's name. */
  P.rests = () => {
    const list = [];
    const seen = new Set();
    const put = (el, way, points) => { const key = `${way}|${origin(el)}`; if (points.length && !seen.has(key)) { seen.add(key); list.push({ i: P.controls.push(el) - 1, at: origin(el), what: words(el), way, points }); } };
    for (const el of document.querySelectorAll("*")) {
      const style = getComputedStyle(el);
      const wide = el.scrollWidth > el.clientWidth + 24 && /auto|scroll/.test(style.overflowX), tall = el.scrollHeight > el.clientHeight + 24 && /auto|scroll/.test(style.overflowY);
      if (!wide && !tall || el === document.body || el === document.documentElement || !shown(el)) continue;
      const box = boxOf(el);
      if (box.w < 60 || box.h < 40 || box.h > H()) continue;
      put(el, "strip", wide ? [[box.w - 14, box.h / 2], [14, box.h / 2]] : [[box.w / 2, box.h - 14], [box.w / 2, 14]]);
    }
    const card = visible("main a[href*='/products/']").map((link) => { let node = link; for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) if (node.querySelector("img") && boxOf(node).h > 160) return node; return null; }).find(Boolean);
    if (card) { const box = boxOf(card); put(card, "card", [[box.w / 2, Math.min(box.h / 3, 120)]]); }
    const photo = visible("[data-desktop-image-zoom], [data-product-gallery] img, .noor-photo")[0];
    if (photo) { const box = boxOf(photo); put(photo, "photo", [[box.w / 3, box.h / 3], [box.w * 0.7, box.h * 0.6]]); }
    const menu = visible("header nav li").find((item) => item.querySelector("[aria-haspopup],[aria-expanded],ul,[role=menu],[data-panel]"));
    if (menu) { const box = boxOf(menu); put(menu, "menu", [[box.w / 2, Math.min(box.h / 2, 20)]]); }
    return list;
  };
  /** What a strip does from picture to picture for `ms`: how far it went, its largest step, when it last moved. */
  P.runs = (i, ms) => new Promise((done) => {
    const el = P.controls[i];
    const at = () => el.scrollLeft + el.scrollTop;
    const began = now(), first = at(), page = scrollY;
    let [before, step, last] = [first, 0, 0];
    const tick_ = () => {
      const is = at();
      if (Math.abs(is - before) > 0.5) { step = Math.max(step, Math.abs(is - before)); last = now() - began; }
      before = is;
      if (now() - began < ms) requestAnimationFrame(tick_);
      else done({ went: Math.round(before - first), step: Math.round(step), last: Math.round(last), page: Math.round(scrollY - page) });
    };
    requestAnimationFrame(tick_);
  });
  /** The controls a resting pointer brought out, and whether something beside the name says it opens them. */
  P.broughtOut = (i) => {
    const el = P.controls[i];
    const links = [...el.querySelectorAll("a[href],button"), ...[...document.querySelectorAll("[data-panel],[role=menu]")].flatMap((panel) => [...panel.querySelectorAll("a[href]")])].filter((each) => shown(each) && boxOf(each).h > 1 && boxOf(each).y > boxOf(el).y + boxOf(el).h - 4);
    return { links: links.length, says: Boolean(el.matches("[aria-haspopup],[aria-expanded]") || el.querySelector("[aria-haspopup],[aria-expanded],summary")) };
  };
  P.swipeState = (i) => { const el = P.controls[i]; return { left: Math.round(el.scrollLeft), photo: P.truth().photo, y: scrollY }; };
}

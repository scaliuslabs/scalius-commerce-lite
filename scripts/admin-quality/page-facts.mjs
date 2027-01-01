// Browser-side half of the dashboard quality harness. These functions run in
// the page (Playwright serialises them), so each is self-contained and returns
// plain data. The judgments live in analysis.mjs, where unit tests reach them.

/** Added before the page's own scripts: first paint, skeletons and when the content settled. */
export const TIMING_INIT = () => {
  const state = (window.__adminQuality = {
    fcp: null,
    settledAt: null,
    skeletonSeen: false,
    skeletonHeight: 0,
    finalHeight: 0,
    mainTextAt: null,
  });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if (entry.name === "first-contentful-paint") state.fcp = entry.startTime;
    }).observe({ type: "paint", buffered: true });
  } catch {
    // No paint timing: the first render reads as unknown.
  }
  const SKELETON = ".animate-pulse,[aria-busy='true']";
  let stableSince = null;
  const tick = () => {
    const now = performance.now();
    const main = document.querySelector("main") || document.body;
    const height = main ? main.scrollHeight : 0;
    const visibleSkeletons = [...document.querySelectorAll(SKELETON)].filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }).length;
    if (visibleSkeletons > 0) {
      state.skeletonSeen = true;
      state.skeletonHeight = height || state.skeletonHeight;
      state.settledAt = null;
      stableSince = null;
    } else if (main && main.innerText.trim().length > 0) {
      state.mainTextAt ??= now;
      state.finalHeight = height;
      if (stableSince === null) stableSince = now;
      if (state.settledAt === null && now - stableSince >= 300) state.settledAt = stableSince;
    } else {
      stableSince = null;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

/** Everything the static rules judge: one pass over the DOM, plain data back. */
export function collectFacts() {
  const describe = (element) => {
    if (!element || element.nodeType !== 1) return String(element);
    const parts = [];
    let current = element;
    while (current && current.nodeType === 1 && parts.length < 4) {
      let part = current.tagName.toLowerCase();
      if (current.id) {
        parts.unshift(`${part}#${current.id}`);
        break;
      }
      const label = current.getAttribute("aria-label") || (current.tagName === "INPUT" ? current.getAttribute("name") || current.getAttribute("placeholder") : "");
      if (label && parts.length === 0) part += `[${label.slice(0, 30)}]`;
      else {
        const classes = typeof current.className === "string" ? current.className.trim().split(/\s+/).filter((name) => name && !name.includes(":") && !name.includes("[")).slice(0, 2) : [];
        if (classes.length) part += `.${classes.join(".")}`;
      }
      parts.unshift(part);
      current = current.parentElement;
    }
    return parts.join(" > ");
  };
  const visible = (element) => {
    if (!element.isConnected) return false;
    if (element.closest("[inert],[aria-hidden='true'],[hidden]")) return false;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "PATH"]);
  const width = document.documentElement.clientWidth;
  const facts = {
    htmlLang: document.documentElement.getAttribute("lang") ?? "",
    htmlDir: document.documentElement.getAttribute("dir") ?? "",
    page: { scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), clientWidth: width },
    offenders: [],
    containers: [],
    scrollingTables: [],
    controls: [],
    fields: [],
    clips: [],
    texts: [],
    main: { exists: false, textLength: 0, hasMedia: false },
  };

  // Main content.
  const main = document.querySelector("main") || document.body;
  if (main) {
    facts.main = { exists: true, textLength: main.innerText.trim().length, hasMedia: Boolean(main.querySelector("img,svg,canvas,video,input,textarea,select")) };
  }

  // Elements past the right edge that no clipping or scrolling ancestor holds in.
  const heldIn = (element) => {
    for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.position === "fixed") return true;
      if (/(hidden|auto|scroll|clip)/.test(style.overflowX)) {
        const rect = parent.getBoundingClientRect();
        if (rect.right <= width + 1 && rect.left >= -1) return true;
      }
    }
    return false;
  };
  const everything = [...document.body.querySelectorAll("*")].filter((element) => !SKIP_TAGS.has(element.tagName.toUpperCase()) && !(element instanceof SVGElement));
  const beyond = everything.filter((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || (rect.right <= width + 1 && rect.left >= -1)) return false;
    return getComputedStyle(element).position !== "fixed" && visible(element) && !heldIn(element);
  });
  facts.offenders = beyond.filter((element) => !beyond.includes(element.parentElement)).slice(0, 10).map(describe);

  // Cards and tables that do not hold their content.
  for (const element of document.querySelectorAll(".shadow-card, table")) {
    if (!visible(element)) continue;
    const style = getComputedStyle(element);
    if (element.tagName === "TABLE") {
      const parent = element.parentElement;
      if (!parent) continue;
      const parentStyle = getComputedStyle(parent);
      if (element.offsetWidth > parent.clientWidth + 1) {
        if (/(auto|scroll)/.test(parentStyle.overflowX)) facts.scrollingTables.push({ sel: describe(element), tableWidth: element.offsetWidth, boxWidth: parent.clientWidth });
        else facts.containers.push({ sel: describe(element), contentWidth: element.offsetWidth, boxWidth: parent.clientWidth, overflowX: parentStyle.overflowX });
      }
      continue;
    }
    if (element.scrollWidth > element.clientWidth + 1) {
      if (/(auto|scroll)/.test(style.overflowX)) {
        if (element.querySelector("table")) facts.scrollingTables.push({ sel: describe(element), tableWidth: element.scrollWidth, boxWidth: element.clientWidth });
      } else {
        facts.containers.push({ sel: describe(element), contentWidth: element.scrollWidth, boxWidth: element.clientWidth, overflowX: style.overflowX });
      }
    }
  }

  // Controls and fields, with the section each belongs to.
  const sectionIds = new Map();
  const sectionOf = (element) => {
    const section = element.closest("form, fieldset, [role=dialog], .shadow-card, section, main") ?? document.body;
    if (!sectionIds.has(section)) sectionIds.set(section, sectionIds.size + 1);
    return sectionIds.get(section);
  };
  const controlSelector = "input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=color]), select, textarea, [role=combobox], button";
  // The variants grid is a table drawn with a grid: its rows hold a small "More" beside a field.
  const excludedAncestors = "table, [role=grid], [data-variant-row], [data-variant-group], [role=menu], [role=listbox], [role=toolbar], [role=tablist], nav, aside, header, .ProseMirror, [data-slot=pagination]";
  for (const element of document.querySelectorAll(controlSelector)) {
    if (!visible(element) || element.closest(excludedAncestors)) continue;
    if (element.matches("[role=tab],[role=menuitem],[role=switch],[role=checkbox],[role=radio],[role=option]")) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width < 24) continue;
    const tag = element.tagName.toLowerCase();
    const isCombobox = element.getAttribute("role") === "combobox";
    const kind = tag === "button" && !isCombobox ? "button" : tag === "select" ? "select" : tag === "textarea" ? "textarea" : isCombobox ? "combobox" : "input";
    const text = (element.textContent ?? "").trim();
    const entry = {
      id: describe(element),
      kind,
      section: sectionOf(element),
      x: rect.left + window.scrollX,
      y: rect.top + window.scrollY,
      w: rect.width,
      h: rect.height,
      iconOnly: kind === "button" && text.length === 0,
    };
    if (kind === "textarea") {
      facts.fields.push(entry);
      continue;
    }
    // A text button in a row, or a field.
    facts.controls.push(entry);
    if (kind !== "button") facts.fields.push(entry);
  }

  // Text that does not fit its box.
  for (const element of everything) {
    if (element.matches("input,textarea,select,option")) continue;
    if (![...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim())) continue;
    if (element.scrollWidth <= element.clientWidth + 2 && element.scrollHeight <= element.clientHeight + 2) continue;
    if (!visible(element)) continue;
    const style = getComputedStyle(element);
    const lineClamp = style.webkitLineClamp && style.webkitLineClamp !== "none" ? Number(style.webkitLineClamp) : 0;
    const rect = element.getBoundingClientRect();
    let hasFullValue = Boolean(element.closest("[title]:not([title=''])") || element.closest("[aria-label]:not([aria-label=''])"));
    if (!hasFullValue) {
      // A label wrapped around a control the label text describes also counts: skip the label's own wrapper.
      hasFullValue = Boolean(element.closest("[data-tooltip],[data-slot=tooltip-trigger]"));
    }
    facts.clips.push({
      sel: describe(element),
      text: element.textContent.trim().slice(0, 60),
      sw: element.scrollWidth,
      cw: element.clientWidth,
      sh: element.scrollHeight,
      ch: element.clientHeight,
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      textOverflow: style.textOverflow,
      lineClamp,
      hasFullValue,
      srOnly: rect.width <= 1 || rect.height <= 1 || /\bsr-only\b/.test(String(element.className)),
    });
    if (facts.clips.length >= 200) break;
  }

  // ── Polish bar geometry (apps/admin-v2/DESIGN.md, "The polish bar") ────────
  const phone = window.innerWidth < 640;
  const rectOf = (element) => element.getBoundingClientRect();
  const round = (value) => Math.round(value * 10) / 10;

  // C1: one control height, 36px from 640px and 44px below.
  const targetHeight = phone ? 44 : 36;
  facts.controlSizes = { target: targetHeight, wrong: [] };
  for (const element of document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=color]), textarea[rows="1"], [role=combobox]')) {
    if (!visible(element) || element.closest(".ProseMirror,[role=listbox],[cmdk-root]")) continue;
    const box = rectOf(element);
    if (box.width < 24) continue;
    if (Math.abs(box.height - targetHeight) > 1) facts.controlSizes.wrong.push(`${describe(element)} (${round(box.height)}px)`);
  }

  // C6: touch targets, at least 24x24, and 44px tall below 640px. A link inside
  // a sentence is exempt; a link on a line of its own is a target like a button.
  facts.touch = [];
  for (const element of document.querySelectorAll("button, a[href], [role=checkbox], [role=switch], [role=radio], [role=tab]")) {
    if (!visible(element)) continue;
    const style = getComputedStyle(element);
    const alone = element.parentElement?.textContent?.trim() === element.textContent?.trim();
    if (element.tagName === "A" && (style.display || "inline") === "inline" && !alone) continue; // a link inside running text
    let box = rectOf(element);
    // A small checkbox or radio counts with the label that wraps it.
    const wrapper = element.closest("label");
    if (wrapper && box.height < 44) {
      const wrapped = rectOf(wrapper);
      box = { width: Math.max(box.width, wrapped.width), height: Math.max(box.height, wrapped.height) };
    }
    if (box.width <= 2 || box.height <= 2 || /\bsr-only\b/.test(String(element.className))) continue; // a skip link is off screen until focused
    const small = box.width < 24 - 0.5 || box.height < 24 - 0.5;
    const shortOnPhone = phone && box.height < 44 - 0.5;
    if (small || shortOnPhone) facts.touch.push(`${describe(element)} (${round(box.width)}x${round(box.height)}px)`);
  }

  // C3: one primary button per view and per open dialog.
  const isOverlay = (element) => element.closest("[role=dialog],[role=alertdialog]");
  facts.primaries = { page: [], dialogs: [] };
  facts.primaries.page = [...document.querySelectorAll(".shadow-button-primary")].filter((element) => visible(element) && !isOverlay(element)).map(describe);
  for (const dialog of document.querySelectorAll("[role=dialog],[role=alertdialog]")) {
    if (!visible(dialog)) continue;
    const inside = [...dialog.querySelectorAll(".shadow-button-primary")].filter(visible);
    if (inside.length > 1) facts.primaries.dialogs.push(inside.map(describe).join(" + "));
  }

  // O1, O2: dialog widths, and never a dialog over a dialog.
  facts.dialogs = [...document.querySelectorAll("[role=dialog],[role=alertdialog]")].filter((element) => visible(element) && element.getAttribute("data-state") !== "closed").map((element) => ({ sel: describe(element), width: Math.round(rectOf(element).width), height: Math.round(rectOf(element).height) }));
  facts.viewportWidth = window.innerWidth;

  // T3, T5, T15: list rows.
  facts.rowHeights = [];
  facts.numeric = [];
  facts.rowLinks = [];
  for (const table of document.querySelectorAll("main table")) {
    if (!visible(table)) continue;
    const rows = [...table.querySelectorAll("tbody tr")].filter(visible);
    // T3 is the index table's: a line table's row is as tall as its product (T16).
    if (rows.length > 1 && table.closest("[data-slot=index-table]")) {
      const heights = rows.map((row) => rectOf(row).height);
      const min = Math.min(...heights);
      const max = Math.max(...heights);
      if (max - min > 1) facts.rowHeights.push({ sel: describe(table), min: round(min), max: round(max), rows: rows.length });
    }
    for (const cell of table.querySelectorAll("td[data-numeric], th[data-numeric]")) {
      if (!visible(cell)) continue;
      const style = getComputedStyle(cell);
      const alignedEnd = /^(end|right|-webkit-right)$/.test(style.textAlign);
      const tabular = style.fontVariantNumeric.includes("tabular-nums");
      if (!alignedEnd || (cell.tagName === "TD" && !tabular)) facts.numeric.push(`${describe(cell)} (text-align ${style.textAlign}, ${tabular ? "tabular" : "proportional"} digits)`);
    }
    const withoutLink = rows.filter((row) => !row.querySelector("a[href]"));
    if (rows.length && withoutLink.length === rows.length) facts.rowLinks.push(describe(table));
  }
  facts.numeric = facts.numeric.slice(0, 10);

  // N3: buttons, tabs, labels and headings never truncate.
  facts.labelClips = [];
  for (const element of document.querySelectorAll("button, label, [role=tab], h1, h2, h3")) {
    if (!visible(element) || !(element.textContent ?? "").trim()) continue;
    if (element.scrollWidth > element.clientWidth + 1 && !/\bsr-only\b/.test(String(element.className))) facts.labelClips.push(`${describe(element)} "${element.textContent.trim().slice(0, 40)}" (${element.scrollWidth}px in ${element.clientWidth}px)`);
    if (facts.labelClips.length >= 20) break;
  }

  // F3: units belong inside the control, not in the label.
  facts.unitLabels = [...document.querySelectorAll("label")].filter((element) => visible(element) && /\(.{1,3}\)\s*$/.test((element.textContent ?? "").trim())).map((element) => `${describe(element)} "${element.textContent.trim().slice(0, 40)}"`).slice(0, 10);

  // S2, S3: label to control 4px, control to help 4px.
  // The boxes only; stackGapFindings() in analysis.mjs judges them.
  const edges = (element) => {
    const { left, right, top, bottom } = rectOf(element);
    return { left, right, top, bottom };
  };
  facts.gapPairs = [];
  for (const label of document.querySelectorAll("label[for]")) {
    const control = document.getElementById(label.getAttribute("for"));
    if (!control || !visible(label) || !visible(control)) continue;
    facts.gapPairs.push({ id: describe(control), kind: "label", above: edges(label), below: edges(control) });
  }
  const groupedHelp = new Set();
  for (const control of document.querySelectorAll("[aria-describedby]")) {
    if (!visible(control) || !control.matches("input,textarea,select,[role=combobox],button")) continue;
    const help = document.getElementById(control.getAttribute("aria-describedby").split(/\s+/)[0]);
    if (!help || !visible(help) || help.closest("[role=tooltip]")) continue;
    const fieldControl = control.closest('[data-slot="field-control"]');
    const field = fieldControl?.parentElement;
    const ownFieldHelp = field?.matches('[data-slot="field"]') && help.parentElement === field
      && help.matches('[data-slot="field-help"],[data-slot="field-error"]');
    // A Field's note describes its whole control group, including list actions.
    if (ownFieldHelp && groupedHelp.has(help)) continue;
    if (ownFieldHelp) groupedHelp.add(help);
    const boundary = ownFieldHelp ? fieldControl : control;
    facts.gapPairs.push({ id: describe(boundary), kind: "help", above: edges(boundary), below: edges(help) });
  }

  // N2: the main scroller does not scroll sideways either.
  const scroller = document.querySelector("#admin-main-scroll");
  facts.scrollerOverflow = scroller && scroller.scrollWidth > scroller.clientWidth + 1 ? { scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth } : null;

  // Visible text and the text attributes, for the leak and language rules.
  const dataSelector = "td, [role=gridcell], .rich-content, .ProseMirror, [data-user-content], [contenteditable=true]";
  const codeSelector = "code, kbd, samp, pre";
  const seen = new Set();
  const addText = (text, element, attr) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    const sel = describe(element);
    const errorStateKind = element.closest('[data-slot="error-state"]')?.getAttribute("data-state-kind") ?? null;
    const key = `${sel}|${attr ?? ""}|${errorStateKind ?? ""}|${clean}`;
    if (seen.has(key) || facts.texts.length >= 4000) return;
    seen.add(key);
    facts.texts.push({ text: clean.slice(0, 300), sel: attr ? `${sel} [${attr}]` : sel, data: Boolean(element.closest(dataSelector)), code: Boolean(element.closest(codeSelector)), errorStateKind });
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest("script,style,noscript,template,[hidden]") || !visible(parent)) continue;
    addText(node.textContent ?? "", parent, null);
  }
  for (const element of document.querySelectorAll("[placeholder],[title],[aria-label],img[alt]")) {
    if (!visible(element) || element.closest("script,style")) continue;
    for (const attr of ["placeholder", "title", "aria-label", "alt"]) {
      const value = element.getAttribute(attr);
      if (value) addText(value, element, attr);
    }
  }
  return facts;
}

/** In the page: where each tick box, radio and switch stands against the words beside it. */
export function collectMarks() {
  const marks = [];
  for (const control of document.querySelectorAll("[role=checkbox],[role=radio],[role=switch]")) {
    const shape = control.firstElementChild && control.getAttribute("role") !== "switch" ? control.firstElementChild : control;
    const box = shape.getBoundingClientRect();
    const ids = control.getAttribute("aria-labelledby");
    const words = (ids && document.getElementById(ids.split(/\s+/)[0])) ?? (control.id && document.querySelector(`label[for="${CSS.escape(control.id)}"]`)) ?? control.closest("label");
    if (!box.width || !words) continue;
    const lines = [];
    const walker = document.createTreeWalker(words, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (control.contains(node) || !node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      lines.push(...[...range.getClientRects()].filter((rect) => rect.width > 1));
    }
    if (!lines.length) continue;
    marks.push({
      name: words.textContent.replace(/\s+/g, " ").trim().slice(0, 50), kind: control.getAttribute("role"),
      box: { left: box.left, right: box.right, middle: (box.top + box.bottom) / 2 },
      words: { left: Math.min(...lines.map((rect) => rect.left)), right: Math.max(...lines.map((rect) => rect.right)) },
      first: (lines[0].top + lines[0].bottom) / 2,
      block: (Math.min(...lines.map((rect) => rect.top)) + Math.max(...lines.map((rect) => rect.bottom))) / 2,
    });
  }
  // A small button at the end of a line of words (a row's "…" or ×): a row that starts at the top hangs it under its line.
  for (const button of document.querySelectorAll("button,a[href]")) {
    const row = button.parentElement;
    const style = row && getComputedStyle(row);
    const box = button.getBoundingClientRect();
    if (!box.width || box.width > 48 || button.innerText.trim() || !style.display.includes("flex") || style.flexDirection !== "row" || !/start|normal/.test(style.alignItems)) continue;
    const beside = button.previousElementSibling ?? button.nextElementSibling;
    if (!beside || beside.matches("button,input,img,svg")) continue;
    const walker = document.createTreeWalker(beside, NodeFilter.SHOW_TEXT);
    const lines = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      lines.push(...[...range.getClientRects()].filter((rect) => rect.width > 1));
    }
    if (!lines.length) continue;
    const first = (lines[0].top + lines[0].bottom) / 2;
    marks.push({
      name: beside.textContent.replace(/\s+/g, " ").trim().slice(0, 50), kind: "button",
      box: { left: box.left, right: box.right, middle: (box.top + box.bottom) / 2 },
      words: { left: Math.min(...lines.map((rect) => rect.left)), right: Math.max(...lines.map((rect) => rect.right)) },
      first, block: first,
    });
  }
  return marks;
}

/**
 * The shades and glows on the page as it is drawn now: gradients that fade out
 * and blurred box shadows, each with the colour it lays on the surface behind
 * it. `shadeFindings` judges them, once in light and once in dark. A table that
 * scrolls sideways is judged at both of its ends, and left where it was.
 */
export async function collectShades() {
  const pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  // Any CSS colour (oklab, color-mix, a name) as the browser paints it.
  const cache = new Map();
  const rgba = (color) => {
    if (!cache.has(color)) {
      pixel.canvas.width = 1;
      pixel.canvas.height = 1;
      pixel.fillStyle = "rgba(0,0,0,0)";
      pixel.fillStyle = color;
      pixel.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
      cache.set(color, [r, g, b, a / 255]);
    }
    return cache.get(color);
  };
  const COLOR = /(?:rgba?|hsla?|oklab|oklch|lab|lch|color)\([^()]*\)|#[0-9a-f]{3,8}\b|\btransparent\b/gi;
  const nameOf = (element) => `${element.tagName.toLowerCase()}${element.getAttribute("data-slot") ? `[data-slot=${element.getAttribute("data-slot")}]` : ""}${element.dataset.pin ? `[data-pin=${element.dataset.pin}]` : ""} "${(element.textContent ?? "").trim().slice(0, 24)}"`;
  const surfaceBehind = (element) => {
    for (let current = element; current; current = current.parentElement) {
      const color = rgba(getComputedStyle(current).backgroundColor);
      if (color[3] > 0.98) return color;
    }
    return [255, 255, 255, 1];
  };
  /** The scroller a sticky cell is pinned in, and how much is hidden on the side it is pinned to. */
  const hiddenUnder = (element) => {
    const style = getComputedStyle(element);
    if (style.position !== "sticky") return null;
    let scroller = element.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement;
    if (!scroller) return null;
    const room = scroller.scrollWidth - scroller.clientWidth;
    const travelled = Math.abs(scroller.scrollLeft);
    const rtl = getComputedStyle(scroller).direction === "rtl";
    const pinned = { start: (rtl ? style.right : style.left) !== "auto", end: (rtl ? style.left : style.right) !== "auto" };
    if (pinned.start) return travelled;
    if (pinned.end) return room - travelled;
    return 0; // Drawn as if pinned, but it scrolls away with the rest.
  };
  const seen = new Map();
  const collect = () => {
    for (const element of document.body.querySelectorAll("*")) {
      if (element instanceof SVGElement || element.closest("iframe,.rich-content,.ProseMirror")) continue;
      for (const part of [null, "::before", "::after"]) {
        const style = getComputedStyle(element, part);
        if (part && (style.content === "none" || style.content === "normal")) continue;
        const gradient = style.backgroundImage.includes("gradient(");
        const shadowed = style.boxShadow !== "none";
        if (!gradient && !shadowed) continue;
        const box = element.getBoundingClientRect();
        if (box.width === 0 || box.height === 0 || style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
        const add = (kind, color, hidden) => {
          const surface = surfaceBehind(kind === "shadow" && !part ? element.parentElement ?? element : part ? element.closest("tr,table") ?? element : element.parentElement ?? element);
          const id = `${nameOf(element)}${part ?? ""}|${kind}|${color.join()}|${surface.join()}|${hidden === null ? "" : hidden > 1}`;
          if (!seen.has(id)) seen.set(id, { sel: `${nameOf(element)}${part ?? ""}`, kind, color, surface, hidden });
        };
        if (gradient) {
          const stops = (style.backgroundImage.match(COLOR) ?? []).map(rgba);
          const strongest = stops.reduce((best, stop) => (stop[3] > best[3] ? stop : best), [0, 0, 0, 0]);
          // Only what fades out over the page: a filled gradient is a surface of its own.
          if (strongest[3] > 0.02 && stops.some((stop) => stop[3] <= 0.02)) add("fade", strongest, hiddenUnder(element));
        }
        if (shadowed) {
          for (const layer of style.boxShadow.split(/,(?![^(]*\))/)) {
            if (layer.includes("inset")) continue;
            const color = rgba((layer.match(COLOR) ?? ["transparent"])[0]);
            const blur = Number.parseFloat(layer.replace(COLOR, "").trim().split(/\s+/)[2] ?? "0");
            if (blur >= 2 && color[3] > 0.02) add("shadow", color, null);
          }
        }
      }
    }
  };
  collect();
  const frame = () => new Promise((resolve) => setTimeout(resolve, 60));
  for (const table of document.querySelectorAll("table")) {
    const scroller = table.parentElement;
    if (!scroller || !/(auto|scroll)/.test(getComputedStyle(scroller).overflowX) || scroller.scrollWidth <= scroller.clientWidth + 1) continue;
    const start = scroller.scrollLeft;
    const end = (getComputedStyle(scroller).direction === "rtl" ? -1 : 1) * (scroller.scrollWidth - scroller.clientWidth);
    scroller.scrollLeft = end;
    await frame();
    collect();
    scroller.scrollLeft = start;
    await frame();
  }
  return [...seen.values()];
}

/**
 * Text that says it is cut but isn't: a line clamp drawing more lines than it
 * allows (a link inside it that is a box of its own), and a truncated cell that
 * widens its table instead (an auto table is never narrower than an unbroken
 * line). The cells are tried with a long name, so short data hides nothing.
 */
export function collectTruncation() {
  const shown = (element) => element.getClientRects().length > 0 && !element.closest("[aria-hidden='true'],[inert]");
  const textIn = (element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.textContent.trim()) return node;
    return null;
  };
  const nameOf = (element) => `${element.tagName.toLowerCase()} "${(element.textContent ?? "").trim().slice(0, 40)}"`;
  const facts = { overClamped: [], widened: [], cutNumbers: [], squeezed: [] };
  const allowed = (element) => {
    const clamp = getComputedStyle(element).webkitLineClamp;
    return clamp && clamp !== "none" ? Number(clamp) : 0;
  };
  for (const element of document.querySelectorAll("main *, [role=dialog] *")) {
    const lines = allowed(element);
    if (!lines || !shown(element)) continue;
    const range = document.createRange();
    range.selectNodeContents(element);
    const bottom = element.getBoundingClientRect().bottom;
    const tops = [...range.getClientRects()].filter((rect) => rect.width > 1 && rect.top < bottom - 2).map((rect) => Math.round(rect.top)).sort((a, b) => a - b);
    const drawn = tops.filter((top, index) => index === 0 || top - tops[index - 1] > 6).length;
    if (drawn > lines) facts.overClamped.push({ sel: nameOf(element), allowed: lines, drawn });
  }
  // A column that got the room its neighbours left: a name cut after a few letters, or a code of one syllable a line.
  for (const element of document.querySelectorAll("main *, [role=dialog] *")) {
    const own = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent.trim()).join(" ");
    const room = element.clientWidth;
    if (own.length < 8 || room === 0 || room >= 96 || !shown(element) || element.closest("button,[role=tab],kbd,th")) continue;
    const style = getComputedStyle(element);
    const letter = Number.parseFloat(style.fontSize) * 0.55;
    if (style.textOverflow === "ellipsis" && element.scrollWidth > room + 1) {
      if (room < letter * 5) facts.squeezed.push(`${nameOf(element)}: cut to ${room}px`);
      continue;
    }
    const range = document.createRange();
    range.selectNodeContents(element);
    const tops = [...range.getClientRects()].map((rect) => Math.round(rect.top)).sort((a, b) => a - b);
    const lines = tops.filter((top, index) => index === 0 || top - tops[index - 1] > 6).length;
    if (lines >= 5) facts.squeezed.push(`${nameOf(element)}: ${lines} lines in ${room}px`);
  }
  // A cut "1,25,000.00" reads as another amount.
  for (const input of document.querySelectorAll('input[inputmode="decimal"], input[inputmode="numeric"]')) {
    if (input.value && shown(input) && input.scrollWidth > input.clientWidth + 1) facts.cutNumbers.push(`${input.getAttribute("aria-label") ?? input.id}: "${input.value}" needs ${input.scrollWidth}px of ${input.clientWidth}px`);
  }
  for (const table of document.querySelectorAll("main table, [role=dialog] table")) {
    // The index-table kit hides columns as they widen: `table-scroll` judges what is left.
    const box = table.parentElement;
    if (!box || !shown(table) || table.closest("[data-slot=index-table]")) continue;
    for (const element of [...table.querySelectorAll("td *, th *")].slice(0, 400)) {
      const style = getComputedStyle(element);
      const single = style.textOverflow === "ellipsis" && style.overflowX !== "visible" && style.whiteSpace === "nowrap";
      if ((!single && !allowed(element)) || !shown(element)) continue;
      const node = textIn(element);
      if (!node) continue;
      const before = table.offsetWidth;
      const value = node.nodeValue;
      node.nodeValue = single ? `${value}${"-LONG-VALUE".repeat(12)}` : `${value}${" and a long name".repeat(12)}`;
      const after = table.offsetWidth;
      node.nodeValue = value;
      if (after > before + 1 && after > box.clientWidth + 1) facts.widened.push({ sel: nameOf(element), before, after, box: box.clientWidth });
    }
  }
  return facts;
}

/** Marks the focused control for the shared visible-focus check, and reports the focus path. */
export function markFocused() {
  const element = document.activeElement;
  if (!element || element === document.body || element === document.documentElement) return { sel: null, offscreen: false, dialog: false };
  element.setAttribute("data-quality-focus", "");
  const rect = element.getBoundingClientRect();
  const label = element.getAttribute("aria-label") || (element.textContent ?? "").trim().slice(0, 30) || element.getAttribute("name") || "";
  return {
    sel: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${label ? ` "${label}"` : ""}`,
    offscreen: rect.width === 0 || rect.height === 0,
    dialog: Boolean(element.closest("[role=dialog],[role=alertdialog]")),
    inDocument: element.isConnected,
    // Q1: a focused control in main must not sit under the top bar.
    underTopBar: Boolean(element.closest("main")) && Boolean(document.querySelector("[data-slot=topbar]")) && rect.top < document.querySelector("[data-slot=topbar]").getBoundingClientRect().bottom - 1,
  };
}

/**
 * Installs the response probe for one interaction: the first pointer, key or
 * click input time, and the first paint after the first DOM change outside
 * `ignoreSelector`. Read the result with `readResponse`.
 */
export function installResponseProbe({ ignoreSelector }) {
  const probe = (window.__adminResponse = { inputAt: null, changedAt: null, paintedAt: null });
  const onInput = (event) => {
    if (probe.inputAt === null) probe.inputAt = event.timeStamp;
  };
  for (const type of ["pointerdown", "keydown", "click"]) document.addEventListener(type, onInput, { capture: true, once: false });
  const observer = new MutationObserver((records) => {
    if (probe.inputAt === null || probe.changedAt !== null) return;
    const relevant = records.some((record) => {
      const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      return target && !(ignoreSelector && target.closest(ignoreSelector));
    });
    if (!relevant) return;
    probe.changedAt = performance.now();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      probe.paintedAt = performance.now();
    }));
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  window.__adminResponseStop = () => observer.disconnect();
}

export function readResponse() {
  const probe = window.__adminResponse;
  window.__adminResponseStop?.();
  if (!probe || probe.inputAt === null) return { ms: null, reason: "no input reached the page" };
  if (probe.paintedAt === null) return { ms: null, reason: "the page did not change" };
  return { ms: Math.max(0, probe.paintedAt - probe.inputAt), reason: null };
}

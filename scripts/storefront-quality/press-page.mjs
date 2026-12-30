// What `--press` runs inside the page: it finds every control, watches the
// screen frame by frame around a press, and says what a buyer saw. Installed
// before the page's own scripts (Playwright serialises `installPress`: keep it
// self-contained). press.mjs presses; the rules and their sentences are here,
// their known pages in press-cases.mjs.

/** Every rule, the costliest for a buyer first. */
export const PRESS_RULES = {
  "pays-under-finger": "Under the finger, where the pressed control was, comes one that pays, orders or deletes.",
  "dead-press": "A press does nothing.",
  "page-scrolled": "A press takes the page away from under the buyer.",
  "buy-out-of-reach": "No buy button is on the screen while the buyer looks at a product.",
  "counted-twice": "Two quick presses on Add make two lines.",
  "contradiction": "Two places on one page say different things.",
  "not-chosen": "What the buyer chose does not show as chosen.",
  "forgotten": "A choice, or the buyer's place, is lost after back, forward or reload.",
  "script-error": "A press ends in a script error.",
  "control-covered": "Something lies over a control.",
  "answer-hidden": "The answer to a press is out of sight or covered.",
  "opens-out-of-sight": "What a press opens does not stand in the window in time, or the page goes dim and nothing stands there.",
  "refusal-unclear": "A refused press does not lead to what is missing.",
  "sold-out-silent": "A sold-out choice is not told in words.",
  "button-changes": "The buy button changes its size with the choice, or goes.",
  "control-moved": "The pressed control moves away from under the finger.",
  "photo-blinks": "A photo disappears before the next one is there.",
  "content-blinks": "The words disappear before the new ones are there.",
  "page-shifts": "A choice pushes the parts around it.",
  "late-shift": "The page still moves half a second after the press.",
  "comes-uninvited": "Something comes or moves that nobody asked for, after the page has loaded.",
  "slow-answer": "Nothing visible answers a press in time.",
  "slow-done": "What was asked takes too long, though the answer is at hand.",
  "swipe-ignored": "A swipe does not move what lies under the finger.",
  "row-ends-flush": "A sideways row does not show that it goes on.",
  "strip-misleads": "The strip of thumbnails changes the photo under a resting or a passing pointer, or runs more than a step.",
  "zoom-uninvited": "The zoom opens while the pointer only passes.",
  "motion-despite": "Something moves although the buyer asked for less motion.",
  "outside-ignored": "A press beside a sheet does not close it.",
  "rest-moves-badly": "What moves under a resting pointer jumps, runs on after it has left, or ignores reduced motion.",
  "rest-only": "What a resting pointer shows cannot be reached by a finger or the keyboard.",
  "focus-astray": "The keyboard's place is lost: behind a dialog, under a bar, or not returned.",
  "escape-ignored": "Escape does not close what is open.",
  "said-twice": "The bar repeats the price and button that stand in view.",
  "menu-hasty": "The menu opens before the pointer rests on it, or closes as soon as it leaves.",
  "search-no-button": "A phone's search field has no button that searches at its end.",
  "sizes-in-list": "Sizes hide in a closed list.",
  "best-case-day": "The delivery is promised for one day, not for a span.",
  "label-moves": "A field's label starts inside it and moves.",
  "field-size": "A field of the checkout does not have the one height.",
  "dots-not-number": "A phone's photo shows dots where the number of the photo belongs.",
  "colours-hidden": "Colours are hidden, or a long row of them does not say how many there are.",
  "two-bars": "Two bars lie over the foot of the page at once.",
  "quiet-outlined": "The second buy button is outlined; it is filled with the panel's ground.",
  "cart-form-place": "The cart hides lines, or puts its form on the wrong page.",
  "facts-differ": "The rows of a list do not show the same facts in the same order.",
  "chips-name-filters": "The chips above a list name filters, not values.",
  "goods-loading": "A list does not begin with 24 goods, or loads more another way than agreed.",
  "missing-not-marked": "A refused press marks some of what is missing, not all of it.",
  "dead-minus": "The minus of a cart line at one is not the bin.",
  "reading-size": "Reading text on a computer is not 18 px in a column of 560.",
  "parts-differ": "The parts below the buying part do not follow one pattern.",
  "filters-order": "Price, size, colour, brand and stars do not come first, or the sorting offers discounts.",
  "card-forgets": "After Add, the card does not keep the number that lies in the cart.",
  "stars-without-number": "Stars stand without their number.",
  "payment-first": "The first way to pay is not the chosen one.",
  "small-text": "Words to be read are under 14 px.",
  "photo-in-box": "A product photo with a white or nearly white ground stands as a box on what lies under it.",
  "no-name": "A control has no name for a screen reader.",
  "field-zooms": "A field's letters are so small that iPhones zoom the page.",
};

/**
 * What today's product page breaks by its design, and its redesign puts right:
 * the rule stays, and the report says so beside the cause.
 */
const WAITS = [/^said-twice\|/, /^contradiction\|.*StickyBuyBar/, /^buy-out-of-reach\|/, /^button-changes\|/, /^row-ends-flush\|.*(?:ProductGallery|BuyForm)/, /^strip-misleads\|/, /^zoom-uninvited\|/, /^(?:field-size|sizes-in-list|search-no-button|menu-hasty|small-text|dots-not-number|colours-hidden|two-bars|quiet-outlined|cart-form-place|facts-differ|chips-name-filters|goods-loading|dead-minus|reading-size|parts-differ|filters-order|card-forgets)\|/];
export const waitsForRedesign = ({ rule, at }) => WAITS.some((pattern) => pattern.test(`${rule}|${at}`));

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
  /** Drawn for the eye: words kept for a screen reader stand in a box of one pixel. */
  const forEyes = (el) => {
    for (let node = el, depth = 0; node && depth < 5; node = node.parentElement, depth += 1) {
      const style = getComputedStyle(node);
      if (/absolute|fixed/.test(style.position) && (node.offsetWidth <= 1 || node.offsetHeight <= 1) && style.overflow !== "visible" || /inset\(50%/.test(style.clipPath)) return false;
    }
    return true;
  };
  const shown = (el) => el.isConnected && el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: false }) && !el.closest("[inert],[aria-hidden=true]") && forEyes(el);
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
  /** Every layer that is drawn, wherever: a browser calls one at the foot of a long page visible, a buyer does not. */
  const layers = () => new Set([...document.querySelectorAll(DIALOG)].filter((el) => { const r = el.getBoundingClientRect(); return shown(el) && r.width > 40 && r.height > 40; }));
  /** A shade lies over the whole window, and nothing in front of it. */
  const dim = () => {
    const over_ = document.elementFromPoint(W() / 2, H() / 2);
    if (!over_ || front()) return false;
    const style = getComputedStyle(over_), box = boxOf(over_);
    const alpha = /rgba?\([^)]*[,/]\s*([\d.]+)\)$|\/\s*([\d.]+)\)$/.exec(style.backgroundColor);
    return style.position === "fixed" && box.w >= W() * 0.95 && box.h >= H() * 0.95 && clean(over_.textContent) === "" && alpha !== null && Number(alpha[1] ?? alpha[2]) > 0.1 && Number(alpha[1] ?? alpha[2]) < 1;
  };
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
      // A heading that folds on a phone only takes no press on a computer.
      if (el.matches("summary") && getComputedStyle(el).pointerEvents === "none") continue;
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
        part: el.closest("header") ? "header" : el.closest("footer") ? "footer" : "main", href: el.getAttribute("href"), type: el.getAttribute("role") === "option" ? "option" : el.getAttribute("type"), needs: Boolean(el.form && el.form.getAttribute("role") !== "search" && [...el.form.elements].some((field) => (field.required || field.getAttribute("aria-required") === "true") && !field.value && shown(targetOf(field)))), combo: el.getAttribute("role") === "combobox" && el.matches("input"), y: box.y + scrollY,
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
    const found = el?.isConnected && origin(el) === key.at && words(el) === key.name && (key.kind === "swipe" || kindOf(el) === key.kind) ? i : P.find(key);
    // Switched off since: nothing to press.
    return P.controls[found]?.matches(":disabled,[aria-disabled=true]") ? -1 : found;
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

  const once = (list, rule, say) => {
    const findings = new Map();
    for (const el of list) {
      const message = findings.has(origin(el)) ? null : say(el);
      if (message) findings.set(origin(el), { rule, at: origin(el), what: words(el), message, t: null, box: boxOf(el) });
    }
    return [...findings.values()];
  };
  /** The keyboard comes to a control of the bar that stays at the top, or back to it from the cart: the page stands still. */
  const headerHolds = () => {
    const control = [...document.querySelectorAll("[data-sticky-header] :is(a[href],button)")].filter(shown).at(-1);
    if (!control || document.documentElement.scrollHeight < H() * 2) return [];
    const was = scrollY, held = document.activeElement;
    window.scrollTo({ top: H() * 0.9, behavior: "instant" });
    const y = scrollY;
    // A product's page on a phone lets its header go: there it is led back to, as any control out of sight.
    const stays = boxOf(control).y < H() && boxOf(control).y + boxOf(control).h > 0;
    control.focus();
    const moved = stays ? Math.round(Math.abs(scrollY - y)) : 0;
    control.blur();
    held?.focus?.({ preventScroll: true });
    window.scrollTo({ top: was, behavior: "instant" });
    return moved > limits.page ? [{ rule: "page-scrolled", at: origin(control), what: words(control), message: `The keyboard on it moves the page ${moved} px, though it stands in the bar at the top.`, t: null, box: boxOf(control) }] : [];
  };
  /** What one sees without pressing: letters, fields and lists as they stand. */
  /** A colour as the browser paints it, whatever way it is written: 0 to 255 a channel, and how solid it is. */
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const painted = (colour) => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = colour; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data]; };
  /** What a studio's grounds (white, and the two greys most common) become where the photo lies, against what lies there. */
  const boxOfPhoto = (img) => {
    const { mixBlendMode: blend, filter } = getComputedStyle(img);
    let under = [255, 255, 255];
    for (let node = img.parentElement; node; node = node.parentElement) { const [r, g, b, solid] = painted(getComputedStyle(node).backgroundColor); if (solid > 250) { under = [r, g, b]; break; } }
    const amount = (name) => Number(new RegExp(`${name}\\(([\\d.]+)\\)`).exec(filter)?.[1] ?? 1);
    const seen = (value) => under.map((ground) => {
      const own = Math.min(255, Math.max(0, (value * amount("brightness") - 127.5) * amount("contrast") + 127.5));
      return blend === "multiply" ? own * ground / 255 : blend === "darken" ? Math.min(own, ground) : own;
    });
    const off = [255, 247, 240].map((value) => ({ value, by: Math.max(...seen(value).map((channel, at) => Math.abs(channel - under[at]))) })).filter(({ by }) => by > 4);
    return off.length > 0 ? `A photo's ground of ${off[0].value} differs by ${Math.round(off[0].by)} of 255 from what lies under it (at most 4).` : null;
  };

  P.asItStands = ({ phone, page }) => [
    ...headerHolds(),
    ...once(visible("[data-gallery-photo] img,[data-gallery-thumbnail] img,.product-card-photo:not(.product-card-hover-image)"), "photo-in-box", boxOfPhoto),
    ...once([...document.querySelectorAll("body *")].filter((el) => [...el.childNodes].some((node) => node.nodeType === 3 && /[\p{L}\p{N}]/u.test(node.textContent)) && !el.closest("script,style,noscript,template,svg,option") && shown(el)), "small-text", (el) => {
      const size = Number.parseFloat(getComputedStyle(el).fontSize);
      if (size >= limits.text) return null;
      // A badge lies on a photo; the cart's count on its sign.
      let onPhoto = Boolean(el.closest("#cart-count,[data-cart-count]"));
      for (let node = el, depth = 0; node && depth < 4 && !onPhoto; node = node.parentElement, depth += 1) onPhoto = getComputedStyle(node).position === "absolute" && Boolean(node.parentElement?.matches(".product-photo-frame") || node.parentElement?.querySelector("img,video"));
      return size >= limits.badgeText && onPhoto ? null : `The letters of "${clean(el.textContent).slice(0, 40)}" are ${Math.round(size * 10) / 10} px (at least ${onPhoto ? limits.badgeText : limits.text}).`;
    }),
    ...once(/^(?:cart|sample-checkout|paying-checkout|landing)$/.test(page) ? visible("form input:not([type=hidden],[type=radio],[type=checkbox],[type=file],[type=submit]),form select,form button[role=combobox]").filter((el) => el.closest("form")?.querySelector("[name*=ddress],[name*=hone]")) : [], "field-size", (el) => {
      let box = el;
      while (box.parentElement && Number.parseFloat(getComputedStyle(box).borderTopWidth) === 0 && box.parentElement !== document.body) box = box.parentElement;
      const high = Math.round(boxOf(box).h);
      return Math.abs(high - limits.field) <= 1 || high > 120 ? null : `The field is ${high} px high (${limits.field}).`;
    }),
    ...once(visible('select[data-sx-buy="option-select"][data-option-definition-id="size"]'), "sizes-in-list", (el) => `${el.options.length - 1} sizes stand in a closed list.`),
    ...once(phone ? visible('input[type=search],[role=search] input[type=text],[role=dialog] input[role=combobox]') : [], "search-no-button", (el) => {
      const field = boxOf(el);
      const own = visible("button,input[type=submit]").filter((each) => { const box = boxOf(each); return Math.abs(box.y + box.h / 2 - field.y - field.h / 2) < 12 && (each.form && each.form === el.form ? each.type === "submit" : /search|খুঁজ|بحث/i.test(nameOf(each))); });
      const rtl = getComputedStyle(el).direction === "rtl";
      const at_ = own.find((each) => { const box = boxOf(each); return box.w >= 43.5 && box.h >= 43.5 && (rtl ? box.x < field.x + field.w / 2 : box.x + box.w > field.x + field.w / 2); });
      return at_ ? null : "No button at its end searches.";
    }),
    ...once([...document.querySelectorAll("main *")].filter((el) => el.children.length === 0 && shown(el) && el.closest("[data-buy-part],[data-sx-product-summary],[data-part*=delivery],[data-delivery],main")), "best-case-day", (el) => {
      const text = clean(el.textContent);
      const day = /\b\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\b|\b(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
      if (text.length > 90 || !/\b(?:arrive|arrives|get it|delivered (?:by|on)|delivery (?:by|on)|receive it)\b/i.test(text) || !day.test(text)) return null;
      return /\d\s*(?:to|–|-)\s*\d|\bto\b|\bbetween\b/i.test(text) ? null : `"${text}" names one day.`;
    }),
  ];

  /** What the closed decisions ask of a page as it stands (docs/STOREFRONT-QUALITY.md, "What was settled"). */
  P.asSettled = ({ phone, page }) => {
    const findings = [];
    const say = (rule, el, message) => findings.push({ rule, at: origin(el), what: words(el), message, t: null, box: boxOf(el) });
    const same = (values) => new Set(values).size <= 1;
    if (page === "product" || visible('[data-sx-buy="option-group"],[data-sx-buy="buy"]').length > 0) {
      const dots = phone ? visible("[data-gallery-dot]") : [];
      if (dots.length > 1) say("dots-not-number", dots[0], `${dots.length} dots; the number would read "1/${dots.length}".`);
      for (const group of visible('[data-sx-buy="option-group"][data-option-definition-id="color"]')) {
        const all = [...group.querySelectorAll('[data-sx-buy="option"]')];
        if (all.length < 2) continue;
        // Colours that are only words: up to three rows of them, or one that slides and says how many.
        const told = clean(group.querySelector("legend,label")?.textContent ?? "").replace(/[০-৯٠-٩]/g, (digit) => DIGITS[digit]).includes(String(all.length));
        if (!group.querySelector("[data-option-swatch]")) {
          const lines = new Set(all.filter(shown).map((each) => Math.round(boxOf(each).y))).size;
          if (all.every(shown) && (lines === 1 ? told || all.every((each) => boxOf(each).x >= -1 && boxOf(each).x + boxOf(each).w <= W() + 1) : lines <= 3)) continue;
        }
        const area = boxOf(group), rows_ = new Set(all.filter(shown).map((each) => Math.round(boxOf(each).y))).size;
        const inside = all.filter((each) => { const box = boxOf(each); return shown(each) && box.x >= -1 && box.x + box.w <= W() + 1; });
        if (all.length <= 12 && (inside.length < all.length || rows_ > 2)) say("colours-hidden", group, `${inside.length} of ${all.length} colours show, in ${rows_} rows (all, in at most two).`);
        if (all.length > 12) {
          if (rows_ > 1 || !told) say("colours-hidden", group, `${all.length} colours stand in ${rows_} rows${told ? "" : " and the label does not say how many"} (one sideways row, "${all.length} colours").`);
        }
        void area;
      }
      const buy = visible('[data-sx-buy="add"],[data-sx-buy="buy"]');
      for (const each of buy.length > 1 ? buy : []) {
        const style = getComputedStyle(each);
        if (/rgba?\(0, 0, 0, 0\)|transparent/.test(style.backgroundColor) || Number.parseFloat(style.borderTopWidth) > 0 && style.borderTopColor !== style.backgroundColor) { say("quiet-outlined", each, "It is drawn with an edge."); break; }
      }
      // Below the buying part: rows of one height with one sign, the goods like it after the last.
      const parts_ = visible("[data-product-part] > summary,[data-product-part] > h2 button,[data-product-module] > h2,[data-product-module] h2:first-child,[data-details-tabs] [role=tab]").filter((each) => !each.closest(".product-shelf") && (each.matches("summary,button") || !each.closest("[data-product-part]")));
      if (page === "product" && parts_.length > 1) {
        const tabs = parts_.filter((each) => each.matches("[role=tab]")), heads = parts_.filter((each) => /^H[1-6]$/.test(each.tagName));
        if (tabs.length > 0 || heads.length > 0) say("parts-differ", tabs[0] ?? heads[0], `${parts_.length - tabs.length - heads.length} parts are rows that open, ${tabs.length} are tabs, ${heads.length} stand open under a title.`);
        else {
          // A title of two lines makes its row higher by a line.
          const heights = parts_.map((each) => { const title = each.querySelector("h2,h3") ?? each, line = Number.parseFloat(getComputedStyle(title).lineHeight) || 24; return Math.round(boxOf(each).h - (title === each ? 0 : Math.max(0, Math.round(boxOf(title).h / line) - 1) * line)); });
          if (new Set(heights.map((height) => Math.max(height, 48))).size > 1) say("parts-differ", parts_[0], `The rows are ${[...new Set(heights)].join(", ")} px high.`);
        }
      }
    }
    if (page === "cart") {
      const { keys } = P.truth(), lines_ = visible("[data-part=line-title]").length, form = visible("form [name*=ddress],form [autocomplete~=tel]")[0];
      if (keys > 0 && keys <= 3 && (lines_ < keys || !form)) say("cart-form-place", form ?? visible("[data-part=line-title]")[0] ?? document.body, lines_ < keys ? `${lines_} of ${keys} lines show.` : `The cart holds ${keys} lines, the form is on another page.`);
      // Only where the form would start below the lines: beside them (from 1024 px) nothing bought is hidden.
      if (keys >= 4 && form && W() < 1024) say("cart-form-place", form, `The cart holds ${keys} lines and its form on one page (from four on the cart stands alone).`);
      for (const quantity of visible("[data-part=line-quantity]")) {
        const minus = quantity.querySelector("button");
        if (amount(quantity.textContent) === 1 && minus && !minus.disabled && !/remove|delete|সরান|মুছ|إزالة|حذف/i.test(nameOf(minus))) { say("dead-minus", minus, `At one the first button says "${words(minus)}".`); break; }
      }
      const ways = visible("[name*=ayment],[class*=payment-method-control],[role=radio][id^=payment-method]").filter((each) => /radio|button/.test(`${each.type ?? ""}${each.getAttribute("role") ?? ""}${each.tagName.toLowerCase()}`));
      if (ways.length > 1 && !isChosen(ways[0])) say("payment-first", ways[0], `"${words(ways.find(isChosen) ?? ways[0])}" is chosen, the first is "${words(ways[0])}".`);
    }
    if (/^(?:category|search)$/.test(page)) {
      const facts = visible("[data-card-facts]").map((each) => [...each.querySelectorAll("[data-fact]")].map((fact) => fact.dataset.fact).join(" "));
      if (!same(facts)) say("facts-differ", visible("[data-card-facts]")[0], `Rows show "${facts[0]}" and "${facts.find((each) => each !== facts[0])}".`);
      const heads = [...document.querySelectorAll(".catalog-facet-summary,.catalog-facet > summary")].map((each) => clean(each.firstElementChild?.textContent ?? each.textContent));
      const chips = visible("[data-catalog-aspect],[data-catalog-chips] a,[data-catalog-chips] button").filter((chip) => heads.includes(words(chip)));
      if (chips.length > 0) say("chips-name-filters", chips[0], `"${chips.slice(0, 3).map(words).join('", "')}" ${chips.length > 1 ? "are filters" : "is a filter"}, not values.`);
      const wanted = [/price|দাম|سعر/i, /size|মাপ|মقاس/i, /colou?r|রং|لون/i, /brand|ব্র্যান্ড|علامة/i, /rating|star|রেটিং|تقييم/i];
      const places = wanted.map((pattern) => heads.findIndex((head) => pattern.test(head))).filter((place_) => place_ >= 0);
      if (heads.length > 0 && places.some((place_, at) => place_ !== at)) say("filters-order", document.querySelector(".catalog-facet-summary,.catalog-facet > summary"), `The filters begin with ${heads.slice(0, 5).map((head) => `"${head}"`).join(", ")}.`);
      const sort = visible("select[name=sort]")[0];
      if (sort && [...sort.options].some((option) => /discount|ছাড়|خصم/i.test(option.textContent))) say("filters-order", sort, "The sorting offers discounts.");
    }
    for (const stars of visible("[data-rating],[role=img][aria-label]").filter((each) => each.matches("[data-rating]") || /\d.*(?:out of|\/|এর মধ্যে|من).*5|৫/i.test(each.getAttribute("aria-label") ?? ""))) {
      let near = stars;
      for (let depth = 0; near && depth < 3; depth += 1, near = near.parentElement) if (/[\d০-৯٠-٩]/.test([...near.childNodes].filter((node) => node !== stars).map((node) => node.nodeType === 3 || node.nodeType === 1 && !/^SVG$/i.test(node.nodeName) && shown(node) ? node.textContent : "").join(""))) break;
      if (!near || near === document.body) { say("stars-without-number", stars, "No number stands beside them."); break; }
    }
    if (!phone) for (const text of visible("[data-rich-content] p, .rich-content p")) {
      const box = boxOf(text), size = Number.parseFloat(getComputedStyle(text).fontSize), beside = Boolean(text.closest("[data-sx-product-summary],[data-product-page] aside"));
      if (clean(text.textContent).length < 160) continue;
      const [wide, high] = beside ? [480, 16] : [560, 18];
      if (box.w > wide + 8 || Math.abs(size - high) > 0.5) { say("reading-size", text, `${Math.round(size)} px in a column of ${Math.round(box.w)} (${high} in at most ${wide}).`); break; }
    }
    return findings;
  };
  /** The goods of a list on the page, each once. */
  const goods = () => new Set(visible("main a[href*='/products/']").filter((link) => !link.closest("[data-recommendations],[data-recently-viewed],footer")).map((link) => link.getAttribute("href").split("?")[0]));
  /** A list from its first goods to its end: how many at first, what loads by itself, whether a button stands after. */
  P.goodsLoading = async (phone) => {
    const counted = visible("[data-catalog-count]")[0];
    const total = amount(counted?.dataset.catalogCount || counted?.textContent || "") ?? Number.POSITIVE_INFINITY;
    const first = goods().size;
    // A category of categories shows a row of goods of each, not a list; where nothing is found stand the goods others buy.
    if (first === 0 || total <= 24 || document.querySelector("[data-catalog-shelves],[data-catalog-empty-state]")) return [];
    const list = visible("main a[href*='/products/']")[0], findings = [];
    const say = (message) => findings.push({ rule: "goods-loading", at: origin(list), what: "the list", message, t: null, box: boxOf(list) });
    if (first !== 24) say(`It begins with ${first} goods (24).`);
    const was = scrollY;
    for (let turn = 0; turn < 3; turn += 1) { window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }); await new Promise((done) => setTimeout(done, 700)); }
    const loaded = goods().size, more = [...document.querySelectorAll("[data-catalog-more],[data-load-more],main button")].some((button) => shown(button) && /more|আরও|المزيد/i.test(nameOf(button)));
    if (first === 24 && phone && loaded !== 24) say(`On a phone ${loaded - 24} more came by themselves (the button at once).`);
    if (first === 24 && !phone && loaded !== 48) say(`On a computer ${loaded - 24} more came by themselves (24, once).`);
    if (!more) say("No button after them shows more.");
    window.scrollTo({ top: was, behavior: "instant" });
    return findings;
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
      // In a sheet the buyer brings it to the middle, clear of the sheet's own bars.
      if (box.y < s.top || box.y + box.h > s.bottom || front()?.contains(strip) && strip.scrollHeight > strip.clientHeight + 8) strip.scrollBy({ top: box.y - s.top - (s.height - box.h) / 2, behavior: "instant" });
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
  const isRestless = (el) => { for (let node = el, depth = 0; node && depth < 3; node = node.parentElement, depth += 1) if (restless.has(node)) return true; return false; };
  /** What an element says and how it looks: words and states apart from colours, which a finger's touch changes for a moment. */
  const read = (el) => {
    const style = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    let text = "";
    for (const node of el.childNodes) if (node.nodeType === 3) text += node.textContent;
    const image = el.tagName === "IMG";
    return {
      what: `${clean(text)}|${image ? el.currentSrc : ""}|${el.value ?? ""}|${chosenOf(el) ?? ""}|${el.getAttribute("aria-expanded") ?? ""}|${el.disabled ? "off" : ""}|${el.getAttribute("aria-invalid") ?? ""}|${/^(?:BUTTON|A|SUMMARY)$/.test(el.tagName) ? `${el.getAttribute("aria-label") ?? ""}|${[...el.querySelectorAll("svg")].map((icon) => (icon.checkVisibility() ? `${icon.innerHTML.length}${getComputedStyle(icon).transform}${getComputedStyle(icon).rotate}` : 0)).join()}${el.tagName === "SUMMARY" ? el.parentElement?.open : ""}` : ""}`,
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
      const style = getComputedStyle(el);
      // (An island's own element has no box, its children have.)
      if (style.display !== "contents" && !el.checkVisibility({ opacityProperty: true })) return;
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
      told: new Set([...document.querySelectorAll("[role=alert],[role=status],[aria-live],[aria-invalid=true]")].filter(shown).map((each) => clean(each.textContent))),
      buy: visible('[data-sx-buy="add"],[data-sx-buy="buy"]').map((button) => ({ button, box: boxOf(button), off: button.disabled, says: clean(button.textContent) })),
      sold: el?.getAttribute("data-option-availability") === "sold_out", lines: P.truth().keys, held: P.truth().lines,
      leads: Boolean(el?.matches("[data-sticky-buy-action]")) && clean(el.textContent) === clean(el.dataset.chooseLabel),
      el, target: el ? targetOf(el) : null, grounds: grounds(first.keys()), stirred: 0, first, last: new Map(first), events: [], frames: [], t0: null, click: null, y0: scrollY, high: document.documentElement.scrollHeight,
      chosen: el ? isChosen(el) : null, active: document.activeElement, focus: document.activeElement, focused: null, signed: null, front: front(), layers: layers(), dim: dim(), stands: null, collected: now(), shifts: [], strips: new Map([...document.querySelectorAll("*")].filter((each) => each.scrollLeft > 0 || each.scrollTop > 0).map((each) => [each, each.scrollLeft + each.scrollTop])),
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
    // Again a little later too: what folds away is gone only when its movement ends, and nothing in the page says so.
    if (dirty && t - rec.collected > 40 || t - rec.stirred < 900 && t - rec.collected > 110) {
      // Seen on such a second look: it came into view or folded away, nobody waits for it.
      const again = !dirty;
      dirty = false;
      rec.collected = t;
      const current = parts();
      for (const part of current) if (!rec.last.get(part)) { const state = read(part); rec.last.set(part, state); rec.events.push({ t, el: part, kind: "new", again }); }
      for (const [part, state] of rec.last) if (state && !current.has(part) && !(part.isConnected && part.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) { rec.last.set(part, null); rec.events.push({ t, el: part, kind: "gone", again }); }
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
    // The ring on the pressed control says that it works, though it is gone again when the answer is there.
    if (rec.signed === null && rec.t0 !== null) {
      const busy = rec.el?.closest('[aria-busy="true"]');
      const ring = busy && getComputedStyle(busy, "::after");
      // At once a tint of its own ink over it, the ring only when it takes longer.
      const tinted = busy && getComputedStyle(busy).backgroundImage !== "none" && Number.parseFloat(getComputedStyle(busy).getPropertyValue("--press-tint")) >= 5;
      if (tinted || ring && ring.content !== "none" && Number(ring.opacity) > 0.5) rec.signed = t;
    }
    if (rec.stands === null && rec.t0 !== null) { const layer = front(); if (layer && layer !== rec.front && !rec.layers.has(layer)) rec.stands = t; }
    if (document.activeElement !== rec.focus) { rec.focus = document.activeElement; if (rec.focus !== document.body) rec.focused = t; }
    if (rec.point && rec.t0 !== null && t - rec.t0 <= limits.guard && !rec.costly) {
      const there = underFinger(rec.point);
      if (there && there !== rec.el && !there.contains(rec.el) && !rec.el.contains(there) && costs(there)) rec.costly = { el: there, t, box: boxOf(there) };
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
      else if (["what", "paint"].includes(kind) && el.children.length < 3 && t > now() - ms * 0.6) restless.add(el);
    }
    for (const [el, count] of moves) if (count > 8) restless.add(el);
    // One jump, or something in front of the page: nobody asked for it.
    const jumps = rec.events.filter((event) => event.kind === "move" && Math.abs(event.dy) > limits.around && (moves.get(event.el) ?? 0) <= 8 && !restless.has(event.el) && !scrollerOf(event.el));
    const findings = [];
    if (jumps.length > 2) findings.push({ rule: "comes-uninvited", at: origin(jumps[0].el), what: words(jumps[0].el), message: `${new Set(jumps.map((event) => event.el)).size} parts move ${Math.round(Math.abs(jumps[0].dy))} px although nobody has touched the page.`, t: null, box: boxOf(jumps[0].el) });
    const guest = front();
    if (guest && guest !== rec.front) findings.push({ rule: "comes-uninvited", at: origin(guest), what: words(guest), message: "It opens in front of the page although nobody has touched it.", t: null, box: boxOf(guest) });
    P.restless = [...new Set([...rec.events.map((event) => event.el)].filter(isRestless).map((el) => `${origin(el)} ${words(el)}`))].slice(0, 12);
    cancelAnimationFrame(rec.raf);
    rec = null;
    return findings;
  };
  /** Before a press: from now on every frame is kept. `point`: where the finger comes down. */
  P.start = (i, how, point = null) => {
    begin(P.controls[i]);
    rec.rests = how === "rest";
    rec.point = point;
    const label = rec.el.labels?.[0];
    if (label && shown(label)) rec.label = { label, y: boxOf(label).y, size: getComputedStyle(label).fontSize, inside: boxOf(label).y >= boxOf(rec.el).y - 2 && !label.contains(rec.el) };
  };
  /** Pays, orders or deletes: by its place in the page or by its words. */
  const COSTS = /\b(?:pay|place (?:the |your )?order|order now|remove|delete)\b|পেমেন্ট|অর্ডার করুন|মুছ|সরান|সরিয়ে|ادفع|اطلب|احذف|إزالة/i;
  const costs = (el) => el.matches('#submitButton,[data-pay-button],[data-part="line-remove"]') || (el.matches("button,input[type=submit],a[href]") && COSTS.test(nameOf(el)));
  /** What a second touch at the same spot would press. */
  const underFinger = ([x, y]) => document.elementFromPoint(x, y)?.closest(CONTROL) ?? null;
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
    // Whatever a press opens, a drawer, a sheet, a menu, the search or the sign-in, stands where the buyer is.
    const away = opened ? null : [...layers()].find((layer) => !record.layers.has(layer));
    if (away) say("opens-out-of-sight", `It opens at ${Math.round(boxOf(away).x)}, ${Math.round(boxOf(away).y)}, outside the window of ${W()} x ${H()}.`, undefined, away);
    else if (!opened && !record.dim && dim()) say("opens-out-of-sight", "The page goes dim and nothing stands in the window.");
    else if (opened && record.stands !== null && record.stands - pressed > limits.stands) say("opens-out-of-sight", `It stands in the window after ${ms(record.stands)} ms (at most ${limits.stands}).`, record.stands, opened);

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
    const far = slid.reduce((most, each) => (Math.abs(each) > Math.abs(most) && !opened && !closed ? each : most), 0);
    const firstMove = record.frames.find((frame) => Math.abs(frame.y - record.y0) > 1)?.t;
    // Scrolled and seen to move: a list that grew above the screen, or a page held still behind a sheet, only counts differently.
    const scrolled = Math.abs(far) > limits.page && (Math.abs(gone) > limits.page || Math.abs(slid.at(-1)) <= limits.page);
    /** The buyer is led on to the next question: the keyboard stands in another field now. */
    const ledOn = document.activeElement !== record.active && document.activeElement !== el && Boolean(document.activeElement?.matches("input,select,textarea,[role=combobox]"));
    const answers = [...events.map((event) => event.t), ...(firstMove ? [firstMove] : []), ...(record.signed ? [record.signed] : []), ...(document.activeElement !== el && record.focused !== null && record.focused >= t0 ? [record.focused] : [])];
    const answer = answers.length ? Math.min(...answers) : null;
    // A photo takes its time on the line, and what the shop suggests besides may come later.
    const done = events.filter((event) => !event.again && !["move", "paint", "ground", "photo"].includes(event.kind) && !last.get(event.el)?.image && !event.el.querySelector?.("img") && !event.el.closest(limits.later)).reduce((latest, event) => Math.max(latest, event.t), pressed);

    // Messages and refused fields: what a press that cannot go through answers with.
    const told = [...document.querySelectorAll("[role=alert],[role=status],[aria-live],[aria-invalid=true]")].filter((each) => shown(each) && boxOf(each).h > 4 && (each.matches("[aria-invalid=true]") || clean(each.textContent) && !record.told.has(clean(each.textContent))) && record.events.some((event) => event.t >= t0 && ["new", "what"].includes(event.kind) && (event.el === each || each.contains(event.el)) && first.get(event.el)?.what !== last.get(event.el)?.what));
    const refused = [...document.querySelectorAll("[aria-invalid=true],[role=alert]")].filter((each) => shown(each) && (each.matches("[aria-invalid=true]") || clean(each.textContent)));

    const asksToScroll = kind === "anchor" || ledOn || (kind === "field" || kind === "select") || record.leads || (refused.length > 0 && /submit|button/.test(kind))
      || /top/i.test(`${el.getAttribute("href") ?? ""} ${[...el.getAttributeNames()].join(" ")}`);
    // A page that has become shorter than where the buyer stood can only move up.
    const shorter = document.documentElement.scrollHeight < record.high - 1 && scrollY + H() >= document.documentElement.scrollHeight - 2;
    if (scrolled && !asksToScroll && !shorter) say("page-scrolled", `The page moves ${Math.round(Math.abs(far))} px ${far > 0 ? "down" : "up"} (at ${ms(firstMove ?? t0)} ms).`, firstMove);

    if (!["field", "select"].includes(kind) && !(record.chosen && kind === "choice") && asked.how !== "rest") {
      // A menu the pointer opened on its way is open already.
      let around = el.parentElement;
      for (let depth = 0; around && depth < 2 && !around.matches("li,[data-menu]"); depth += 1) around = around.parentElement;
      const hovered = kind === "opens" && Boolean(el.closest("header,nav")) && Boolean(around?.matches(":hover")) && [...around.querySelectorAll("a[href]")].filter((each) => !mine(each) && shown(each) && boxOf(each).y > record.box.y + record.box.h - 4).length > 1;
      if (answer === null && hovered) { /* nothing more to show */ }
      else if (answer === null) { if (!(kind === "tab" && record.chosen) && !el.matches("[aria-current]:not([aria-current=false])")) say("dead-press", "Nothing on the screen changes.", pressed); }
      else if (answer - pressed > limits.answer) say("slow-answer", `The first visible answer comes after ${ms(answer)} ms (at most ${limits.answer}).`, answer);
      if (done - pressed > limits.done) {
        const late = events.findLast((event) => event.t === done);
        say("slow-done", `The screen is complete after ${ms(done)} ms (at most ${limits.done}); last comes "${words(late.el)}".`, done, el);
        findings.at(-1).why = origin(late.el);
      }
    }

    if (record.costly) {
      say("pays-under-finger", `${ms(record.costly.t)} ms after the press "${words(record.costly.el)}" stands under the finger.`, record.costly.t);
      findings.at(-1).why = origin(record.costly.el);
    }
    if (record.label && shown(record.label.label)) {
      const { label, y, size, inside } = record.label;
      if (inside && (Math.abs(boxOf(label).y - y + (scrollY - record.y0)) > 2 || getComputedStyle(label).fontSize !== size)) say("label-moves", `"${words(label)}" goes from the middle of the field to its top.`);
    }

    // The control under the finger.
    const strips = [...record.strips].some(([strip, was]) => strip.contains(target) && Math.abs(strip.scrollLeft + strip.scrollTop - was) > 1) || Boolean(scrollerOf(target) && scrollerOf(target) !== front() && record.events.some((event) => event.kind === "move" && event.el !== target && scrollerOf(target)?.contains(event.el)));
    // "Read more" and "Load more" go down with what they brought: more of what already stood there, or of their own text.
    const fresh = events.filter((event) => event.kind === "new").map((event) => event.el);
    const kin = new Set(seen.map(([part]) => origin(part)));
    // A group that closes at the foot of a page takes the page's end up with it.
    const more = el.matches("[data-catalog-load-more], footer summary") || (el.hasAttribute("aria-expanded") && ["opens", "toggle"].includes(kind)) || (fresh.length > 2 && fresh.filter((part) => kin.has(origin(part))).length > fresh.length / 2);
    if (!scrolled && !opened && !closed && !strips && !more && shown(target) && record.box) {
      // A refusal may take one line under its field.
      const room = refused.length > 0 && told.length > 0 && /submit|button/.test(kind) ? Math.max(...told.map((each) => (each.matches("[role=alert],[role=status],[aria-live]") ? boxOf(each).h : 0))) + 16 : 0;
      /** A button that grows with its words keeps one of its edges, or its middle. */
      const sideways = (box) => [box.x - record.box.x, box.x + box.w - record.box.x - record.box.w, box.x + box.w / 2 - record.box.x - record.box.w / 2].reduce((least, each) => (Math.abs(each) < Math.abs(least) ? each : least));
      const away = record.frames.filter((frame) => frame.box).map((frame) => ({ t: frame.t, dx: sideways(frame.box), dy: frame.box.y + frame.box.h / 2 - record.box.y - record.box.h / 2 }))
        .filter(({ dx, dy, t }) => t > t0 && Math.max(Math.abs(dx), Math.abs(dy)) > limits.control + room);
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
    // Another shelf in the place of the first: most of what stood there is gone.
    const swapped = [...first].filter(([part, state]) => state.y < H() && state.y + state.h > 0 && !mine(part) && !last.get(part)).length > seen.length * 0.25;
    if (pushed.length > 0 && !swapped && !opened && !closed && !scrolled && !reveals && !el.closest("[data-catalog-switch]") && (asked.how === "rest" || ["choice", "toggle"].includes(kind) || /^(?:add|buy)$/.test(el.getAttribute("data-sx-buy") ?? "") || /decrease|increase/.test(el.getAttribute("data-buy-field-part") ?? ""))) {
      const top = pushed.reduce((a, b) => (b.state.y < a.state.y ? b : a));
      const cause = events.filter((event) => ["new", "gone", "what"].includes(event.kind) && !event.el.contains(top.part)).map((event) => event.el).filter((each) => boxOf(each).y <= top.state.y + 4).at(-1);
      const by = pushed.reduce((most, each) => (Math.abs(each.dy) > Math.abs(most) ? each.dy : most), 0);
      say("page-shifts", `${pushed.length} parts below move ${Math.round(Math.abs(by))} px ${by > 0 ? "down" : "up"}, first "${words(top.part)}"${cause ? `, pushed by "${words(cause)}"` : ""}.`, record.events.find((event) => event.el === top.part && event.kind === "move")?.t);
      if (cause) findings.at(-1).why = origin(cause);
    }
    const late = events.filter((event) => event.kind === "move" && event.t - pressed > limits.settled && Math.abs(event.dy) > limits.around && first.has(event.el) && !opened?.contains(event.el) && !record.frames.some((frame, index, all) => index > 0 && Math.abs(frame.t - event.t) < 20 && Math.abs(frame.y - all[index - 1].y) > 1) && !scrollerOf(event.el));
    // What a buyer types is answered when he pauses: the results may come later.
    if (late.length > 1 && !opened && !closed && kind !== "field") say("late-shift", `${new Set(late.map((event) => event.el)).size} parts still move ${ms(late[0].t)} ms after the press, first "${words(late[0].el)}".`, late[0].t);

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
      // Parts that come are looked for every 40 ms: a shorter gap is the judge's own.
      if (least > 80 && empty.length > 1 && empty.at(-1).t - empty[0].t > 32) say("content-blinks", `${Math.round((1 - Math.min(...empty.map((frame) => frame.letters)) / least) * 100)}% of the words on the screen are gone for ${Math.round(empty.at(-1).t - empty[0].t + 16)} ms.`, empty[0].t);
    }

    // The choice shows as chosen.
    if (kind === "choice" && el.isConnected && shown(target) && asked.how === "press" && !record.chosen) {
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

    // The buy button: the same box whatever it says; a sold-out choice says so; two quick presses are one line.
    if (kind === "choice" && !scrolled) for (const { button, box: was } of record.buy) {
      const is = shown(button) ? boxOf(button) : null;
      if (is === null || is.h < 2) { say("button-changes", `"${words(button)}" goes with this choice.`, undefined, button, was); findings.at(-1).box = was; break; }
      if (Math.abs(is.w - was.w) > 1 || Math.abs(is.h - was.h) > 1) { say("button-changes", `It becomes ${Math.round(is.w)} x ${Math.round(is.h)}, it was ${Math.round(was.w)} x ${Math.round(was.h)}.`, undefined, button); break; }
    }
    if (record.sold && kind === "choice" && isChosen(el) && record.buy.length > 0 && record.buy.every(({ off }) => !off)) {
      const told_ = record.buy.some(({ button, says }) => shown(button) && (button.disabled || clean(button.textContent) !== says)) || events.some((event) => event.kind === "what" && event.el.closest('[data-buy-part="stock"],[data-sx-buy="stock-badge"]'));
      if (!told_) say("sold-out-silent", "It is sold out; neither the button nor the stock line says so.");
    }
    if (asked.how === "twice" && el.matches('[data-sx-buy="add"]') && P.truth().keys - record.lines > 1) say("counted-twice", `${P.truth().keys - record.lines} lines came into the cart.`);
    // Refused: the keyboard stands at what is missing.
    const missing = refused.filter((each) => !record.told.has(clean(each.textContent)) || each.matches("[aria-invalid=true]"));
    if (/submit|button/.test(kind) && told.length > 0 && missing.some((each) => each.matches("[aria-invalid=true]")) && !opened) {
      const now_ = document.activeElement;
      const near = now_ && now_ !== document.body && now_ !== el && missing.some((each) => each === now_ || Math.abs(boxOf(each).y - boxOf(now_).y) < 160);
      if (!near) say("refusal-unclear", `"${words(missing.find((each) => each.matches("[aria-invalid=true]")))}" is missing, the keyboard stands ${now_ && now_ !== document.body ? `on "${words(now_)}"` : "nowhere"}.`);
    }

    const asks = el.form ?? el.closest("form");
    if (missing.some((each) => each.matches("[aria-invalid=true]")) && kind === "submit" && asks) {
      const empty = [...document.querySelectorAll("input,select,textarea")].filter((field) => (field.form === asks) && (field.required || field.getAttribute("aria-required") === "true") && shown(targetOf(field)) && (field.matches("[type=radio]") ? ![...asks.elements].some((each) => each.name === field.name && each.checked) : field.matches("[type=checkbox]") ? !field.checked : !field.value) && field.getAttribute("aria-invalid") !== "true");
      if (empty.length > 0) say("missing-not-marked", `"${words(empty[0])}" is missing too and not marked${empty.length > 1 ? `, with ${empty.length - 1} more` : ""}.`, undefined, empty[0]);
    }
    // Add on a card: the card says how many lie in the cart.
    const card = el.closest("article,li");
    if (asked.how === "press" && card && !el.closest("[data-sx-product-summary],[role=dialog],[data-part=line]") && P.truth().lines > record.held && !/[1-9১-৯١-٩]/.test([...card.querySelectorAll("button,[data-card-quantity]")].filter(shown).map((each) => clean(each.textContent)).join(" "))) say("card-forgets", "It is in the cart; the card shows no number.");

    // The answer stands where the buyer looks.
    if (told.length > 0) {
      const there = told.map((each) => ({ each, box: boxOf(each) }));
      const loud = there.filter(({ each }) => each.matches("[role=alert],[aria-invalid=true]"));
      if (loud.length > 0 && !loud.some(({ box }) => box.y < H() - 4 && box.y + box.h > 4)) say("answer-hidden", `The message "${words(loud[0].each)}" stands ${loud[0].box.y < 0 ? "above" : "below"} the screen.`, undefined, loud[0].each);
      else if (loud.length > 0) {
        // Several fields may be refused; one of the messages in view must be free.
        const seen_ = loud.filter(({ box }) => box.y < H() - 4 && box.y + box.h > 4).map(({ each, box }) => ({ each, cover: over(each, box) }));
        if (seen_.every(({ each, cover }) => cover && !each.contains(cover) && !inFront?.contains(each))) say("answer-hidden", `The answer "${words(seen_[0].each)}" lies under "${words(seen_[0].cover)}".`, undefined, seen_[0].each);
      }
    }
    return {
      findings: findings.concat(P.contradictions()), answer: answer === null ? null : ms(answer), done: ms(done), opened: Boolean(opened), y: record.y0, dialog: Boolean(inFront), chosen: isChosen(el), kind,
      refused: refused.length, t0: performance.timeOrigin + pressed, frames: record.frames.filter((_, index, all) => index % Math.ceil(all.length / 40) === 0).map((frame) => ({ t: Math.round(frame.t - pressed), box: frame.box })),
      connected: el.isConnected && shown(target),
    };
  }
  window.addEventListener("beforeunload", () => { P.leaving = true; });

  // ── What the page says about itself ──
  const DIGITS = { "০": 0, "১": 1, "২": 2, "৩": 3, "৪": 4, "৫": 5, "৬": 6, "৭": 7, "৮": 8, "৯": 9, "٠": 0, "١": 1, "٢": 2, "٣": 3, "٤": 4, "٥": 5, "٦": 6, "٧": 7, "٨": 8, "٩": 9 };
  const latin = (text) => clean(text).replace(/[০-৯٠-٩]/g, (digit) => DIGITS[digit]);
  const amount = (text) => { const found = /[\d][\d,٬]*(?:[.٫]\d+)?/.exec(latin(text)); return found ? Number(found[0].replace(/[,٬]/g, "").replace("٫", ".")) : null; };
  /** The photo in view, whichever way the page marks it, and the photo it is. */
  const photoInView = () => visible("[data-gallery-photo][data-current] img,[data-mobile-main-image],[data-desktop-main-image]")[0] ?? null;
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
    const photo = photoInView() ?? visible('[data-product-gallery] img, [class*="product"] figure img').find((img) => boxOf(img).w > 200);
    const fields = Object.fromEntries(visible("input:not([type=hidden],[type=password],[type=file],[type=search]),select,textarea").filter((el) => (el.name || el.id) && !el.closest('[data-sx-buy="option-group"]')).map((el) => [`${el.id || el.name}${el.type === "radio" ? `:${el.value}` : ""}`, el.matches("[type=radio],[type=checkbox]") ? el.checked : el.value]));
    let [lines, keys] = [null, 0];
    try {
      const items = Object.values(JSON.parse(localStorage.getItem("cart:v3") ?? "{}").items ?? {});
      [lines, keys] = [items.reduce((sum, line) => sum + (line.quantity ?? 0), 0), items.length];
    } catch { /* storage is off */ }
    return { chosen, price: latin(visible('[data-sx-buy="price"]')[0]?.textContent), photo: photo?.currentSrc ?? null, fields, lines, keys, goods: goods().size, y: scrollY, query: location.search.replace(/[?&]__gallery_entry=[^&]*/, "") };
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
    const stage = photoInView(), thumb = visible('[data-gallery-thumbnail][aria-current="true"]').find((each) => (each.dataset.mediaKind ?? "image") === "image");
    const [shownId, markedId] = [stage?.closest("[data-gallery-photo]")?.dataset.galleryPhoto, thumb?.value];
    if (shownId && markedId && shownId !== markedId) say("contradiction", thumb, `Photo "${markedId}" is marked, "${shownId}" is shown.`);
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
    return { at: origin(el), what: words(el), box, inView, tiny: box.w <= 1 || box.h <= 1, cover: cover ? words(cover) || origin(cover) : null, same: i >= 0 && (P.controls[i] === el || P.controls[i]?.contains(el)), y: box.y + scrollY, inFront: front()?.contains(el) ?? false, photo: Boolean(el.closest("[data-gallery-photo][data-current]")) };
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
      list.push({ i: P.controls.push(el) - 1, at: origin(el), what: words(el), way: el.matches("[data-gallery-track]") ? "photo" : "strip" });
    }
    const stage = visible("[data-mobile-swipe] [data-image-stage=mobile]")[0];
    if (stage) list.push({ i: P.controls.push(stage) - 1, at: origin(stage), what: words(stage), way: "photo" });
    return list;
  };
  /** Rows that go on beyond their edge: the edge cuts an item, so that one sees it. */
  P.flushRows = () => {
    const findings = new Map();
    for (const el of document.querySelectorAll("main *")) {
      const style = getComputedStyle(el);
      const wide = el.scrollWidth > el.clientWidth + 24 && /auto|scroll/.test(style.overflowX);
      if (!wide || !shown(el) || findings.has(origin(el))) continue;
      const box = boxOf(el);
      let items = [...el.children];
      while (items.length === 1 && items[0].children.length > 0) items = [...items[0].children];
      items = items.filter((item) => boxOf(item).w > 8);
      if (box.w < 120 || items.length < 3 || items.every((item) => boxOf(item).w > box.w * 0.85)) continue;
      const rtl = style.direction === "rtl", edge = Math.max(0, Math.min(W(), rtl ? box.x : box.x + box.w));
      const seenPart = items.map(boxOf).map((item) => (rtl ? item.x + item.w - edge : edge - item.x)).map((part, at) => ({ part, whole: boxOf(items[at]).w })).filter(({ part, whole: all }) => part > 0 && part < all);
      if (!seenPart.some(({ part, whole: all }) => part >= limits.peek && all - part >= limits.peek)) findings.set(origin(el), { rule: "row-ends-flush", at: origin(el), what: words(el), message: seenPart.length ? `Of the next item ${Math.round(seenPart[0].part)} px show, of ${Math.round(seenPart[0].whole)}.` : "It ends with a whole item at its edge.", t: null, box });
    }
    return [...findings.values()];
  };
  /** From the top of the page to the end of the buy buttons: where no buy button is on the screen. */
  P.buyInReach = async () => {
    const row = visible('[data-buy-part="actions"],[data-sx-buy="ctas"]')[0], add = visible('[data-sx-buy="add"]')[0];
    if (!row || !add || add.disabled) return [];
    const until = boxOf(row).y + scrollY, was = scrollY, without = [], twice = new Set();
    for (let y = 0; y <= Math.max(0, until - 40); y += Math.round(H() / 3)) {
      window.scrollTo({ top: y, behavior: "instant" });
      await frames(3);
      await new Promise((done) => setTimeout(done, 260));
      const there = visible('[data-sx-buy="add"],[data-sx-buy="buy"],[data-sticky-buy-action]').some((each) => { const box = boxOf(each); return box.y >= -2 && box.y + box.h <= H() + 2; });
      if (!there) without.push(Math.round(scrollY));
      const bars = new Set();
      for (const x of [0.1, 0.5, 0.9]) for (const y_ of [8, 40, 72, 104]) for (let node = document.elementFromPoint(W() * x, H() - y_); node && node !== document.body; node = node.parentElement) {
        const style = getComputedStyle(node), box = boxOf(node);
        if (/fixed|sticky/.test(style.position) && box.w > W() * 0.8 && box.h < 160 && box.y > H() * 0.6 && node.querySelector("a[href],button")) { bars.add(node); break; }
      }
      if (bars.size > 1 && twice.size === 0) for (const bar of bars) twice.add(bar);
    }
    window.scrollTo({ top: was, behavior: "instant" });
    const second = twice.size > 1 ? [{ rule: "two-bars", at: origin([...twice][1]), what: words([...twice][1]), message: `"${[...twice].map((bar) => words(bar).slice(0, 24)).join('" and "')}" lie over the foot together.`, t: null, box: boxOf([...twice][1]) }] : [];
    return second.concat(without.length ? [{ rule: "buy-out-of-reach", at: origin(row), what: words(add), message: `Scrolled to ${[...new Set(without)].slice(0, 4).join(", ")} px, no buy button is on the screen.`, t: null, box: boxOf(row) }] : []);
  };
  /** What still moves with less motion asked for: what the eye sees, not whether a press is taken. */
  P.motion = () => {
    const found = new Map();
    for (const each of document.getAnimations()) {
      const time = each.effect?.getComputedTiming(), target = each.effect?.target;
      if (each.playState !== "running" || !target || !shown(target) || (time.duration ?? 0) <= limits.calm) continue;
      const names = [...new Set((each.effect.getKeyframes?.() ?? []).flatMap((frame) => Object.keys(frame)).filter((name) => !["offset", "easing", "composite", "computedOffset", "pointerEvents"].includes(name)))];
      if (names.length > 0) found.set(origin(target), { rule: "motion-despite", at: origin(target), what: words(target), message: `${names.join(", ")} still take${names.length > 1 ? "" : "s"} ${Math.round(time.duration)} ms.`, t: null, box: boxOf(target) });
    }
    return [...found.values()];
  };
  /** The strip of thumbnails on a computer: its thumbnails, and what photo and strip do for `ms`. */
  P.thumbs = () => {
    const all = visible("[data-gallery-thumbnail]");
    const strip = all[0] ? scrollerOf(all[0]) ?? all[0].parentElement : null;
    if (!strip || all.length < 3) return null;
    const s = boxOf(strip);
    const boxes = all.filter((each) => strip.contains(each)).map(boxOf).filter((box) => box.y >= s.y - 1 && box.y + box.h <= s.y + s.h + 1 && box.x >= s.x - 1 && box.x + box.w <= s.x + s.w + 1);
    const [a, b] = boxes;
    return { i: P.controls.push(strip) - 1, at: origin(strip), what: words(strip), box: s, boxes, step: b ? Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) : 0 };
  };
  P.watchStrip = (i, ms) => new Promise((done) => {
    const el = P.controls[i], file = () => /media\/([^/.]+)/.exec(P.truth().photo ?? "")?.[1] ?? null, at = () => el.scrollLeft + el.scrollTop;
    const began = now(), first = at(), photos = [file()];
    const look = () => { const is = file(); if (is !== null && is !== photos.at(-1)) photos.push(is); if (now() - began < ms) requestAnimationFrame(look); else done({ photos: photos.slice(1), went: Math.round(Math.abs(at() - first)) }); };
    requestAnimationFrame(look);
  });
  P.zoomed = (ms) => new Promise((done) => {
    const began = now();
    const look = () => { if (visible("[data-gallery-photo][data-zoomed]").length > 0 || visible("[data-desktop-zoom-layer]").some((layer) => Number(getComputedStyle(layer).opacity) > 0.15)) done(true); else if (now() - began < ms) requestAnimationFrame(look); else done(false); };
    look();
  });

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
    const photo = visible("[data-gallery-photo][data-current], [data-desktop-image-zoom], [data-product-gallery] img, .noor-photo")[0];
    if (photo) { const box = boxOf(photo); put(photo, "photo", [[box.w / 3, box.h / 3], [box.w * 0.7, box.h * 0.6]]); }
    const menu = visible("header nav li").find((item) => item.querySelector("[aria-haspopup],[aria-expanded],ul,[role=menu],[data-panel]"));
    if (menu) { const box = boxOf(menu); put(menu, "menu", [[box.w / 2, Math.min(box.h / 2, 20)]]); }
    return list;
  };
  /** When a menu's links are there while the pointer is on its name, or gone once it has left (ms; null: not within the time). */
  P.menuTime = (i, ms, wanted) => new Promise((done) => {
    const began = now();
    const look = () => { if (P.broughtOut(i).links > 1 === wanted) done(Math.round(now() - began)); else if (now() - began < ms) requestAnimationFrame(look); else done(null); };
    look();
  });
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

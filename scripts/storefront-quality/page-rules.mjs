// The audit's accessibility and overflow checks. Runs inside the page (Playwright serialises it): keep it self-contained.

/** The harness's own checks in the focus region; returns findings without width/gating. */
export function pageChecks({ focus, locale, dir }) {
  const findings = [];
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
      const classes = typeof current.className === "string" ? current.className.trim().split(/\s+/).filter((name) => name && !name.includes(":")).slice(0, 2) : [];
      if (classes.length) part += `.${classes.join(".")}`;
      parts.unshift(part);
      current = current.parentElement;
    }
    return parts.join(" > ");
  };
  const roots = focus.include.flatMap((selector) => [...document.querySelectorAll(selector)]);
  const excluded = (focus.exclude ?? []).flatMap((selector) => [...document.querySelectorAll(selector)]);
  const inFocus = (element) => roots.some((root) => root.contains(element)) && !excluded.some((root) => root.contains(element));
  const visible = (element) => {
    if (!element.isConnected) return false;
    if (element.closest("[inert],[aria-hidden='true'],[hidden]")) return false;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const push = (rule, impact, message, nodes) => {
    if (nodes.length) findings.push({ rule, source: "harness", impact, message, count: nodes.length, nodes: nodes.slice(0, 10).map(describe) });
  };

  if (!/\S/.test(document.body.innerText)) {
    findings.push({ rule: "focus-missing", source: "harness", impact: "critical", message: "The page draws no words at all.", count: 1, nodes: ["body"] });
    return { findings, metrics: {} };
  }
  if (roots.length === 0) {
    findings.push({ rule: "focus-missing", source: "harness", impact: "serious", message: `Nothing on the page matches the entry's region (${focus.include.join(", ")}): the variant rendered nothing.`, count: 1, nodes: focus.include });
    return { findings, metrics: {} };
  }

  // Horizontal overflow: the page scrolls sideways; name the elements past the edge.
  const width = document.documentElement.clientWidth;
  const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  // Horizontal overflow. The storefront clips the root (`html, body {
  // overflow-x: clip }`), so content past the edge is cut off rather than
  // scrolled: look for it directly, not only at the scroll width.
  const clipped = (element) => {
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
  const offenders = [...document.body.querySelectorAll("*")].filter((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || (rect.right <= width + 1 && rect.left >= -1)) return false;
    return getComputedStyle(element).position !== "fixed" && visible(element) && !clipped(element);
  });
  if (scrollWidth > width + 1 || offenders.length) {
    // The outermost offenders only.
    const outer = offenders.filter((element) => !offenders.includes(element.parentElement));
    const focused = outer.filter(inFocus);
    const widest = Math.max(scrollWidth, ...outer.map((element) => Math.ceil(element.getBoundingClientRect().right)));
    findings.push({
      rule: focused.length || outer.length === 0 ? "overflow" : "overflow-outside-focus",
      source: "harness",
      impact: "serious",
      message: scrollWidth > width + 1
        ? `The page scrolls sideways: ${scrollWidth}px of content in a ${width}px viewport.`
        : `Content reaches ${widest}px in a ${width}px viewport and is cut off at the edge (the root clips it).`,
      count: Math.max(1, (focused.length ? focused : outer).length),
      nodes: (focused.length ? focused : outer).slice(0, 10).map(describe),
    });
  }

  const interactiveSelector = "a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex],[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox],[role=slider],[contenteditable=true]";
  const interactive = [...document.querySelectorAll(interactiveSelector)].filter((element) => inFocus(element) && visible(element));

  // Keyboard: every visible control can take focus (roving tab stops count once per group).
  const unreachable = interactive.filter((element) => {
    // A focus target (a skip link's <main tabindex="-1">) is not a control.
    if (!element.matches("a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox],[role=slider]")) return false;
    if (element.matches(":disabled,[aria-disabled='true']")) return false;
    // An option of a list a combobox drives (aria-activedescendant): the combobox keeps the focus.
    const listbox = element.matches("[role=option]") ? element.closest("[role=listbox]") : null;
    if (listbox?.id && document.querySelector(`[role=combobox][aria-controls~="${CSS.escape(listbox.id)}"]`)) return false;
    // A roving tab stop: one sibling takes Tab, arrows move between them.
    const roving = element.parentElement?.querySelector(":scope > [tabindex='0']");
    if (roving) return false;
    return element.tabIndex < 0;
  });
  // Elements that look clickable (pointer cursor) but are not controls and hold none.
  const pointerOnly = [...document.querySelectorAll("div,span,li,img,svg,label,p")].filter((element) => {
    if (!inFocus(element) || !visible(element)) return false;
    if (element.closest(interactiveSelector) || element.querySelector(interactiveSelector)) return false;
    if (element.tagName === "LABEL" && element.control) return false;
    return getComputedStyle(element).cursor === "pointer" && getComputedStyle(element.parentElement ?? element).cursor !== "pointer";
  });
  push("keyboard-unreachable", "serious", "A visible control cannot take keyboard focus (tabindex -1 or not a control).", [...unreachable, ...pointerOnly]);

  // Images without intrinsic dimensions reserve no space while they load.
  const images = [...document.querySelectorAll("img")].filter((image) => inFocus(image) && visible(image) && !(image.getAttribute("width") && image.getAttribute("height")) && getComputedStyle(image).aspectRatio === "auto");
  push("img-dimensions", "moderate", "An image has no width and height attributes or CSS aspect-ratio, so it can shift the layout as it loads.", images);

  // Language of the page and of its parts.
  const html = document.documentElement;
  const pageLang = (html.getAttribute("lang") ?? "").toLowerCase();
  if (!pageLang.startsWith(locale)) push("lang", "serious", `The page language is "${pageLang || "(none)"}"; this entry renders "${locale}".`, [html]);
  const pageDir = (html.getAttribute("dir") ?? "ltr").toLowerCase();
  if (pageDir !== dir) push("dir", "serious", `The page direction is "${pageDir}"; "${locale}" reads ${dir}.`, [html]);
  // Letters and digits only: the taka sign (U+09F2, U+09F3) is a currency
  // symbol, not a passage in Bangla, so a price needs no lang (WCAG 3.1.2).
  const scripts = [["bn", /[\u0980-\u09F1\u09F4-\u09FF]/], ["ar", /[؀-ۿ]/]];
  const mislabelled = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !inFocus(parent) || parent.closest("script,style,noscript,template") || !visible(parent)) continue;
    const text = node.textContent ?? "";
    for (const [language, pattern] of scripts) {
      if (!pattern.test(text)) continue;
      const declared = (parent.closest("[lang]")?.getAttribute("lang") ?? "").toLowerCase();
      if (!declared.startsWith(language)) mislabelled.add(parent);
    }
  }
  push("lang-of-parts", "minor", "Bangla or Arabic text sits in an element whose language says otherwise (WCAG 3.1.2: add lang to the part).", [...mislabelled]);

  // Up to 40 focusable controls for the visible-focus check that follows.
  for (const element of interactive.filter((each) => each.tabIndex >= 0 && !each.matches(":disabled")).slice(0, 40)) {
    element.setAttribute("data-quality-focus", "");
  }
  return { findings, metrics: { scrollWidth, clientWidth: width, interactive: interactive.length } };
}

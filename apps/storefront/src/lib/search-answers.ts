/**
 * What the search sheet answers while one types (components/search/SearchSheet.astro): first the way to all results,
 * which a phone's keyboard would cover at the end, then words to finish what was typed, categories, products with
 * photo, name and price, and pages. Answers stay, dimmed, until the next ones stand, so nothing jumps. The last five
 * searches are kept in this browser alone.
 */
import { priceLineClaim } from "@scalius/shared/money";
import { isSearchableQuery } from "@scalius/shared/search-query";
import { formatMoney } from "./currency";
import { currentPresence, pagePath } from "./presence-url";
import { productHref } from "@/lib/product-link";
import { getProductImageUrl, hasProductImage } from "./product-media";
import { PredictiveSearchBusyError, cachedPredictiveSearch, fetchPredictiveSearch, predictiveSearchDelay, type PredictiveSearchItem, type PredictiveSearchResponse } from "./predictive-search";
import { fetchRecommendationsFromBrowser, recommendationTitle } from "./recommendations";
import { normalizeSearchQuery } from "./search-query";
import { formatCount, pageLanguage } from "./store-time-zone";
import { storefrontCopy, storefrontLanguage } from "./storefront-copy";
import { onTextEdit } from "./text-edits";
import { mediaGroundOf } from "@scalius/shared/media-variants";

const RECENT_KEY = "scalius:searches:v1";
const RECENT_MAX = 5;
const PRODUCTS_MAX = 6;

/** The searches this browser kept, the newest first; none where storage is closed. */
export function recentSearches(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((each): each is string => typeof each === "string" && each !== "" && each.length <= 200).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function keepSearches(next: string[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next.slice(0, RECENT_MAX)));
  } catch { /* A convenience: without storage there is none. */ }
}

export function rememberSearch(query: string): void {
  const word = normalizeSearchQuery(query);
  if (word) keepSearches([word, ...recentSearches().filter((each) => each.toLocaleLowerCase() !== word.toLocaleLowerCase())]);
}

/** Up to three whole words the answers hold that begin with the last word typed, each as the whole search. */
export function finishedSearches(query: string, names: readonly string[]): string[] {
  const at = query.lastIndexOf(" ") + 1;
  const start = query.slice(at).toLocaleLowerCase();
  if (start.length < 2) return [];
  const words = names.flatMap((name) => name.toLocaleLowerCase().split(/[^\p{L}\p{M}\p{N}-]+/u)).filter((word) => word.startsWith(start) && word !== start);
  return [...new Set(words)].slice(0, 3).map((word) => query.slice(0, at) + word);
}

const SVG = "http://www.w3.org/2000/svg";
function icon(path: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS(SVG, "path"));
  svg.firstElementChild!.setAttribute("d", path);
  return svg;
}
const CLOCK = "M12 7v5l3 2M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0";
const CROSS = "M7 7l10 10M17 7 7 17";
const LENS = "M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0m2 9-3.8-3.8";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Array<Node | string>): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const row = (href: string, name: string, more: { icon?: string; kind?: string; className?: string } = {}) =>
  element("li", { className: more.className ?? "" }, element("a", { href }, ...(more.icon ? [icon(more.icon)] : []), element("span", {}, name), ...(more.kind ? [element("small", {}, more.kind)] : [])));

export function startSearchAnswers(dialog: HTMLDialogElement): void {
  const form = dialog.querySelector<HTMLFormElement>("[data-search-form]")!;
  const input = form.querySelector<HTMLInputElement>("input[name='q']")!;
  if (form.dataset.live !== undefined) return void dialog.dispatchEvent(new CustomEvent("search:refresh"));
  form.dataset.live = "";
  const answers = dialog.querySelector<HTMLElement>("[data-search-answers]")!;
  const opening = dialog.querySelector<HTMLElement>("[data-search-start]")!;
  const recent = opening.querySelector<HTMLElement>("[data-search-recent]")!;
  const status = dialog.querySelector<HTMLElement>("[data-search-status]")!;
  const all = storefrontCopy(storefrontLanguage(pageLanguage()));
  const copy = all.searchSheet;
  const searchHref = (query: string) => pagePath(`/search?${new URLSearchParams({ q: query })}`);
  let shown = "";
  let timer = 0;
  let asked: AbortController | null = null;
  let gaps: number[] = [];
  let last = 0;

  function drawRecent(): void {
    const kept = recentSearches();
    recent.hidden = kept.length === 0;
    recent.querySelector("ul")!.replaceChildren(...kept.map((query) => {
      const each = row(searchHref(query), query, { icon: CLOCK });
      const forget = element("button", { type: "button" }, icon(CROSS));
      forget.setAttribute("aria-label", copy.forget(query));
      forget.addEventListener("click", () => {
        keepSearches(recentSearches().filter((other) => other !== query));
        drawRecent();
        input.focus({ preventScroll: true });
      });
      each.append(forget);
      return each;
    }));
  }

  function good(item: PredictiveSearchItem): HTMLElement {
    const name = item.name ?? item.title ?? "";
    const regular = item.price ?? 0;
    const paid = item.discountedPrice ?? regular;
    const { compareAt } = priceLineClaim({ current: paid, regular });
    const amount = formatMoney(paid);
    const price = element("strong", {}, item.priceVaries ? all.price.from(amount) : amount, ...(compareAt === null ? [] : [element("s", {}, formatMoney(compareAt))]));
    if (compareAt !== null) price.dataset.low = "";
    if (item.availableForSale === false) price.replaceChildren(element("small", {}, all.stock.soldOut));
    const photo = hasProductImage(item.imageUrl)
      ? element("span", { className: "photo-table" }, element("img", { className: "photo", src: getProductImageUrl(item.imageUrl, 160), alt: "", width: 48, height: 48, decoding: "async" }))
      : element("i");
    const ground = mediaGroundOf(item.imageUrl);
    if (ground) photo.dataset.ground = ground;
    return element("li", { className: "srch-good" }, element("a", { href: pagePath(productHref(item, currentPresence())) }, photo, element("span", {}, element("b", {}, name)), price));
  }

  /** Every state is drawn whole, in one step. */
  function draw(query: string, found: PredictiveSearchResponse | "failed" | null): void {
    delete answers.dataset.old;
    delete form.dataset.busy;
    shown = found && found !== "failed" ? query : "";
    if (!found) {
      answers.replaceChildren();
      opening.hidden = false;
      status.textContent = "";
      return drawRecent();
    }
    if (found === "failed") {
      const again = element("button", { type: "button", className: "button-line" }, copy.again);
      again.addEventListener("click", () => { input.focus({ preventScroll: true }); ask(query); });
      answers.replaceChildren(element("p", { className: "srch-note" }, copy.failed, again));
      opening.hidden = true;
      status.textContent = copy.failed;
      return;
    }
    const products = found.products.slice(0, PRODUCTS_MAX);
    const nothing = products.length + found.categories.length + found.pages.length === 0;
    status.textContent = nothing ? copy.none(query) : copy.found(formatCount(products.length), products.length === 1);
    opening.hidden = !nothing;
    recent.hidden = true;
    if (nothing) return answers.replaceChildren(element("p", { className: "srch-note" }, copy.none(query)));
    const corrected = found.correctedQuery && found.correctedQuery !== query ? found.correctedQuery : null;
    const words = corrected ? [] : finishedSearches(query, [...products, ...found.categories].map((item) => item.name ?? item.title ?? ""));
    const ideas = element("div", { className: "srch-words" }, ...words.map((word) => {
      const idea = element("button", { type: "button", className: "chip" }, word);
      idea.addEventListener("click", () => { input.value = word; input.focus({ preventScroll: true }); refresh(); });
      return idea;
    }));
    answers.replaceChildren(element("ul", {},
      row(searchHref(corrected ?? query), corrected ? copy.allForInstead(corrected, query) : copy.allFor(query), { icon: LENS, className: "srch-all" }),
      ...(words.length > 0 ? [element("li", {}, ideas)] : []),
      ...found.categories.slice(0, 2).map((item) => row(pagePath(`/categories/${item.slug}`), item.name ?? item.title ?? "", { kind: copy.category })),
      ...products.map(good),
      ...found.pages.slice(0, 2).map((item) => row(pagePath(item.contentType === "article" ? `/blog/${item.slug}` : `/${item.slug}`), item.title ?? item.name ?? "", { kind: item.contentType === "article" ? copy.article : copy.page }))));
  }

  function ask(query: string): void {
    asked?.abort();
    asked = new AbortController();
    const { signal } = asked;
    form.dataset.busy = "";
    if (answers.childElementCount > 0) answers.dataset.old = "";
    fetchPredictiveSearch(query, signal).then(
      (found) => { if (!signal.aborted) draw(query, found); },
      (error: unknown) => {
        if (signal.aborted) return;
        // The shop asked to wait: the ring turns on, and it is asked again by itself.
        if (error instanceof PredictiveSearchBusyError) timer = window.setTimeout(() => ask(query), error.retryAfterMs);
        else draw(query, "failed");
      },
    );
  }

  /** The field says what is wanted: at once from what this page knows, else after a pause in the typing. */
  function refresh(): void {
    const query = normalizeSearchQuery(input.value);
    window.clearTimeout(timer);
    if (query === shown && query !== "") {
      // Back at the words whose answers stand: what was asked since is no longer wanted.
      asked?.abort();
      delete answers.dataset.old;
      delete form.dataset.busy;
      return;
    }
    if (!isSearchableQuery(query)) {
      asked?.abort();
      return draw("", null);
    }
    const known = cachedPredictiveSearch(query);
    if (known) {
      asked?.abort();
      return draw(query, known);
    }
    form.dataset.busy = "";
    timer = window.setTimeout(() => ask(query), predictiveSearchDelay(gaps, query));
  }
  dialog.addEventListener("search:refresh", refresh);

  // Suggestions follow every step of a composed word: Android's keyboard composes each word until its space.
  onTextEdit(input, () => {
    const now = performance.now();
    if (last > 0) gaps = [...gaps.slice(-2), now - last];
    last = now;
    refresh();
  }, undefined, { live: true });
  form.querySelector("[data-search-clear]")!.addEventListener("click", () => {
    input.value = "";
    input.focus({ preventScroll: true });
    refresh();
  });
  form.addEventListener("submit", () => rememberSearch(input.value));
  answers.addEventListener("click", (event) => { if ((event.target as Element).closest("a")) rememberSearch(input.value); }, { capture: true });
  // The arrows walk from the field through what stands under it and back; a letter goes to the field again.
  dialog.addEventListener("keydown", (event) => {
    // An input method walks its own list of words with them.
    if (event.isComposing) return;
    const steps = [input, ...dialog.querySelectorAll<HTMLElement>(".srch-body a[href]")].filter((each) => each === input || each.getClientRects().length > 0);
    const at = steps.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const to = steps[Math.min(steps.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))];
      event.preventDefault();
      to?.focus();
    } else if (at > 0 && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== " ") {
      input.focus({ preventScroll: true });
    }
  });
  drawRecent();
  // What sells, or is new, stands under the categories: read once, with the first opening.
  void fetchRecommendationsFromBrowser([], 4).then((found) => {
    const goods = opening.querySelector<HTMLElement>("[data-search-goods]")!;
    if (!found?.products.length) return;
    goods.querySelector("h2")!.textContent = recommendationTitle(found.reason);
    goods.querySelector("ul")!.replaceChildren(...found.products.map((product) => good(product as PredictiveSearchItem)));
    goods.hidden = false;
  });
  refresh();
}

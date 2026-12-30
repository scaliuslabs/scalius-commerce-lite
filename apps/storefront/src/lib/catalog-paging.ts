// The goods of a listing past its first page, and how they stand. Every page is
// a link first (`?page=2`), so crawlers and a browser without script walk
// through ordinary pages. With script "Show 24 more" adds the next page's
// goods below; a computer adds the first page's next 24 by itself, once. Who
// comes back from a product finds the same goods loaded and stands where he
// stood. Pictures or rows is the buyer's own choice, kept in this browser.
import { formatCount } from "./store-time-zone";

/** "484", or "1,000+" when the API counted to its cap and more products match. */
export function catalogCountText(total: number, capped = false): string {
  return `${formatCount(total)}${capped ? "+" : ""}`;
}

const GRID = "[data-catalog-results] .product-grid";
const VIEW_KEY = "scalius:listing-view";

/** The goods of another page of this listing, and where the page after it is. */
async function readPage(href: string): Promise<{ cards: Element[]; next: string | null } | null> {
  const response = await fetch(href, { headers: { Accept: "text/html" }, credentials: "same-origin" });
  if (!response.ok) return null;
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const cards = [...(page.querySelector(GRID)?.children ?? [])];
  for (const image of cards.flatMap((card) => [...card.querySelectorAll("img")])) {
    // What is added lies below the screen.
    image.loading = "lazy";
    image.decoding = "async";
    image.removeAttribute("fetchpriority");
  }
  return cards.length > 0 ? { cards, next: page.querySelector("a[data-catalog-load-more]")?.getAttribute("href") ?? null } : null;
}

interface Note {
  /** Pages of goods that lay in the list, how high it was, and where the buyer stood. */
  pages: number;
  high: number;
  y: number;
}

export function setupCatalogPaging(): void {
  const more = document.querySelector<HTMLElement>("[data-catalog-more]");
  const grid = document.querySelector<HTMLElement>(GRID);
  const link = more?.querySelector<HTMLAnchorElement>("a[data-catalog-load-more]");
  if (!more || !grid || !link || more.dataset.bound) return;
  more.dataset.bound = "true";
  const progress = more.querySelector<HTMLElement>("[data-catalog-progress]");
  const bar = more.querySelector<HTMLElement>(".lst-bar > span");
  const failed = more.querySelector<HTMLElement>("[data-catalog-failed]");
  const note = `listing:${location.pathname}${location.search}`;
  let pages = 1;
  let busy = false;

  const load = async (): Promise<HTMLElement | null> => {
    if (busy || !link.isConnected) return null;
    busy = true;
    link.setAttribute("aria-busy", "true");
    if (failed) failed.textContent = "";
    const page = await readPage(link.href).catch(() => null);
    link.removeAttribute("aria-busy");
    busy = false;
    if (!page) {
      // The page stays, with everything on it; the button tries again.
      if (failed) failed.textContent = link.dataset.failed ?? "";
      return null;
    }
    pages += 1;
    const [first] = page.cards.map((card) => document.adoptNode(card) as HTMLElement);
    // The new goods stand where the button stood; the browser would hold on to the button and carry the buyer past them.
    document.documentElement.style.overflowAnchor = "none";
    grid.append(...page.cards);
    requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.style.removeProperty("overflow-anchor")));
    const total = Number(progress?.dataset.total);
    const shown = Number(new URL(link.href).searchParams.get("page")) * Number(link.dataset.limit) - Number(link.dataset.limit) + page.cards.length;
    if (progress) progress.textContent = (progress.dataset.words ?? "").replace("{shown}", formatCount(shown)).replace("{total}", progress.dataset.totalText ?? formatCount(total));
    if (bar) bar.style.inlineSize = `${Math.round((shown / Math.max(1, total)) * 100)}%`;
    if (page.next) {
      link.setAttribute("href", page.next);
      link.textContent = (link.dataset.words ?? "").replace("{count}", formatCount(Math.min(Number(link.dataset.limit), Math.max(1, total - shown))));
    } else link.remove();
    document.dispatchEvent(new CustomEvent("catalog:more"));
    return first ?? null;
  };

  link.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const keyboard = event.detail === 0;
    // The keyboard goes on at the first new product; a finger stays where it is.
    void load().then((first) => { if (keyboard) first?.querySelector<HTMLElement>("a[href]")?.focus({ preventScroll: true }); });
  });

  // Back from a product: the same goods, the same place.
  window.addEventListener("pagehide", () => {
    try {
      if (pages > 1) sessionStorage.setItem(note, JSON.stringify({ pages, high: grid.offsetHeight, y: window.scrollY } satisfies Note));
      else sessionStorage.removeItem(note);
    } catch {
      // No storage: the page opens at its first goods.
    }
  });
  const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  let kept: Note | null = null;
  try {
    if (navigation?.type === "back_forward") kept = JSON.parse(sessionStorage.getItem(note) ?? "null") as Note | null;
  } catch {
    kept = null;
  }
  if (kept) {
    // Its height first, so that the place is there before the goods are; the goods stand at its top, none grows to fill
    // it, and the browser holds on to none of them while the rest come.
    const { y, high, pages: had } = kept;
    history.scrollRestoration = "manual";
    Object.assign(grid.style, { minBlockSize: `${high}px`, alignContent: "start" });
    document.documentElement.style.overflowAnchor = "none";
    window.scrollTo(0, y);
    void (async () => {
      while (pages < had && await load());
      grid.style.removeProperty("min-block-size");
      grid.style.removeProperty("align-content");
      history.scrollRestoration = "auto";
    })();
    return;
  }
  // Where the theme lets the goods come by themselves: three times, then the button, so that what stands under them stays within reach.
  if (!more.hasAttribute("data-by-itself")) return;
  let left = 3;
  const ahead = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    ahead.unobserve(more);
    void load().then((came) => {
      if (came && (left -= 1) > 0) ahead.observe(more);
    });
  }, { rootMargin: "1200px 0px" });
  ahead.observe(more);
}

/**
 * Puts the buyer's own choice of pictures or rows before the goods paint: the
 * frame just before the script names the pictures' grid. Constant code, so the
 * page policy names it by its hash.
 */
export const CATALOG_VIEW_RESTORE_SCRIPT = '(function(s){try{var f=s.previousElementSibling,v=localStorage.getItem("scalius:listing-view");if(v)f.firstElementChild.setAttribute("data-grid",v==="rows"?v:f.getAttribute("data-pictures"))}catch(e){}})(document.currentScript)';

export function setupCatalogSwitch(): void {
  const box = document.querySelector<HTMLElement>("[data-catalog-switch]");
  const grid = document.querySelector<HTMLElement>(GRID);
  const pictures = grid?.parentElement?.dataset.pictures;
  if (!box || !grid || !pictures) return;
  const mark = () => box.querySelectorAll<HTMLButtonElement>("button").forEach((button) => button.setAttribute("aria-pressed", String((button.dataset.view === "rows") === (grid.dataset.grid === "rows"))));
  mark();
  box.addEventListener("click", (event) => {
    const view = (event.target as Element).closest<HTMLElement>("button")?.dataset.view;
    if (!view) return;
    grid.dataset.grid = view === "rows" ? "rows" : pictures;
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
    mark();
  });
}

/** On a phone the row of filters leaves while one reads on and is back with the first move up. */
export function setupCatalogTools(): void {
  const tools = document.querySelector<HTMLElement>("[data-catalog-tools]");
  if (!tools || tools.dataset.bound) return;
  tools.dataset.bound = "true";
  let last = window.scrollY;
  window.addEventListener("scroll", () => {
    const y = window.scrollY;
    if (Math.abs(y - last) < 8) return;
    tools.toggleAttribute("data-away", y > last && y > tools.offsetTop + 200);
    last = y;
  }, { passive: true });
}

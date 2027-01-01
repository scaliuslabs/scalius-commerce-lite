// Shared, opt-in actions for core and app markup. Themes can keep custom
// popovers: only these attributes participate, and prevented events stay theirs.
// It hears each press from here on, so that what a press opens knows where that press was.
import "@/lib/double-press";
import { pagePath } from "@/lib/presence-url";
import { onTextEdit } from "@/lib/text-edits";
import { STOREFRONT_SEARCH_SCOPE_PARAM } from "@scalius/shared/storefront-routes";

let uninstall: (() => void) | undefined;

/** Release a theme's top layer before a core modal captures its return focus. */
function handOffPopover(target: Element | null): void {
  const popovers: HTMLElement[] = [];
  for (let popover = target?.closest<HTMLElement>("[popover]"); popover;
    popover = popover.parentElement?.closest<HTMLElement>("[popover]")) {
    if (typeof popover.hidePopover === "function" && popover.matches(":popover-open")) popovers.push(popover);
  }
  if (popovers.length === 0) return;
  for (const popover of popovers) {
    if (popover.isConnected && popover.matches(":popover-open")) popover.hidePopover();
  }
  // A control inside the now-closed drawer cannot receive restored focus.
  // Prefer its visible invoker; native hidePopover may already restore it.
  const outer = popovers.at(-1)!;
  if (!outer.id) return;
  const invoker = Array.from(document.querySelectorAll<HTMLElement>("[popovertarget]")).find((control) =>
    control.getAttribute("popovertarget") === outer.id && !outer.contains(control)
    && !control.hidden && !control.matches(":disabled")
    && getComputedStyle(control).visibility !== "hidden" && control.getClientRects().length > 0);
  invoker?.focus({ preventScroll: true });
}

/**
 * How the search opens over the page: SearchSheet.astro, where the page has one, brings the code with it. The pages
 * without one (the cart, the payment step) load none, and a search asked for there is the search page.
 */
let openSearch = (_typed?: string, _from: Element | null = null): void => location.assign(pagePath("/search"));
export function searchOpensWith(open: typeof openSearch): void {
  openSearch = open;
}

/** Install once for the document; delegation also covers replaced app markup. */
export function installStorefrontActions(): () => void {
  if (uninstall) return uninstall;
  // The press's own element, inside a buyer page chrome's open shadow root too (components/private/PrivateChrome.astro):
  // a document listener otherwise sees only the shadow host. There a theme's markup reaches a store behaviour only
  // through the rebuild's closed list (`INERT_BEHAVIOURS`: `data-search-open`, `data-account-link`), never through
  // the ids and attributes the store's own markup carries (`#account-link`, `data-open-auth`).
  const targetOf = (event: Event) => {
    const first = event.composedPath()[0];
    return first instanceof Element ? first : event.target instanceof Element ? event.target : null;
  };
  const inChrome = (element: Element) => {
    const root = element.getRootNode();
    return root instanceof ShadowRoot && root.host.localName === "scalius-chrome";
  };
  const SEARCH = "[data-search-open]";
  const ACCOUNT = "#account-link, [data-account-link]";
  const matching = (target: Element | null, page: string, chrome: string | null) =>
    target ? (inChrome(target) ? (chrome === null ? null : target.closest(chrome)) : target.closest(page)) : null;
  const modified = (event: MouseEvent) => event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  const searchPressed = (event: Event) => {
    event.preventDefault();
    const target = targetOf(event);
    handOffPopover(target);
    const field = target?.closest<HTMLFormElement>("[data-header-search]") ?? null;
    openSearch(field?.querySelector<HTMLInputElement>("input[name='q']")?.value, field);
  };
  const click = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || modified(event)) return;
    const target = targetOf(event);
    if (matching(target, SEARCH, "[data-search-open]") || (event.detail > 0 && target?.matches("[data-search-inline]"))) {
      searchPressed(event);
    } else if (target && matching(target, "[data-open-auth]", null)) {
      // A sign-in button: opens the dialog whatever the sign-in hint says
      // (`data-open-auth="sign_in"` names the intent).
      const intent = target.closest("[data-open-auth]")!.getAttribute("data-open-auth");
      event.preventDefault();
      handOffPopover(target);
      window.dispatchEvent(new CustomEvent("open-auth-modal", intent ? { detail: { intent } } : undefined));
    } else if (matching(target, ACCOUNT, "[data-account-link]")) {
      // This non-authoritative cookie is only a UI hint. Read it at the click,
      // so a login/logout in another tab doesn't leave a captured stale value.
      if (document.cookie.split(";").some((cookie) => cookie.trim() === "cs_auth=1")) return;
      event.preventDefault();
      handOffPopover(target);
      window.dispatchEvent(new CustomEvent("open-auth-modal"));
    }
  };
  // The first letters typed in a header's search field (the store's, or a theme's `searchForm()`) move with the
  // buyer into the sheet, which is in the page already: it opens in the same step, so the next letter lands in its
  // field. A search scoped to a department (a theme's `category` select) stays a plain form.
  const input = (event: Event) => {
    const field = event.target;
    if (!(field instanceof HTMLInputElement) || field.name !== "q") return;
    const form = field.closest<HTMLFormElement>("[data-header-search]");
    if (!form || (form.querySelector<HTMLSelectElement>(`[data-search-scope], select[name="${STOREFRONT_SEARCH_SCOPE_PARAM}"]`)?.value ?? "") !== "") return;
    if (!field.value.trim()) return;
    handOffPopover(field);
    openSearch(field.value, form);
  };
  const shortcut = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.key !== "k" || event.defaultPrevented) return;
    event.preventDefault();
    openSearch();
  };
  const submit = (event: SubmitEvent) => {
    if (event.defaultPrevented) return;
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-header-search]")) return;
    const scope = form.querySelector<HTMLSelectElement>("[data-search-scope]")?.value ?? "";
    if (!scope.startsWith("/categories/")) return;
    const target = new URL(scope, window.location.origin);
    const query = (form.querySelector<HTMLInputElement>("input[name='q']")?.value ?? "").trim();
    if (query) target.searchParams.set("q", query);
    event.preventDefault();
    window.location.assign(pagePath(target.pathname + target.search));
  };
  document.addEventListener("click", click);
  document.addEventListener("keydown", shortcut);
  document.addEventListener("submit", submit);
  // Mid-composition (an input method's "ল" before "লাল") nothing is handed
  // over: the sheet would take the first step and the composed word after it.
  const removeTextEdit = onTextEdit(document, input);
  const remove = () => {
    if (uninstall !== remove) return;
    document.removeEventListener("click", click);
    document.removeEventListener("keydown", shortcut);
    document.removeEventListener("submit", submit);
    removeTextEdit();
    uninstall = undefined;
  };
  uninstall = remove;
  return remove;
}

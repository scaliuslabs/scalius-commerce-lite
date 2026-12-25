import { noteListingFocus } from "@/lib/listing-focus";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export const CATALOG_FILTER_HISTORY_KEY = "__scaliusCatalogFilter";

type CatalogFilterRuntimeWindow = Window & {
  __scaliusCatalogFilterCleanup?: () => void;
};

function historyState(): Record<string, unknown> {
  return history.state && typeof history.state === "object" ? history.state : {};
}

function clearFilterHistoryMarker(): void {
  if (historyState()[CATALOG_FILTER_HISTORY_KEY] !== true) return;
  const nextState = { ...historyState() };
  delete nextState[CATALOG_FILTER_HISTORY_KEY];
  history.replaceState(nextState, "", window.location.href);
}

export function navigateToCatalogFilterSearch(params: URLSearchParams): void {
  const search = params.toString();
  noteListingFocus();
  if (historyState()[CATALOG_FILTER_HISTORY_KEY] === true) {
    clearFilterHistoryMarker();
    window.location.replace(
      `${window.location.pathname}${search ? `?${search}` : ""}`,
    );
    return;
  }
  window.location.search = search;
}

export function setupCatalogFilterDialog({
  toggleId = "mobile-filter-toggle",
  closeId = "mobile-filter-close",
  dialogId = "filter-section",
}: {
  toggleId?: string;
  closeId?: string;
  dialogId?: string;
} = {}): void {
  const toggle = document.getElementById(toggleId);
  const close = document.getElementById(closeId);
  const dialog = document.getElementById(dialogId);
  if (
    !(toggle instanceof HTMLButtonElement) ||
    !(close instanceof HTMLButtonElement) ||
    !dialog
  )
    return;
  if (dialog.dataset.dialogBound === "true") return;

  const runtimeWindow = window as CatalogFilterRuntimeWindow;
  runtimeWindow.__scaliusCatalogFilterCleanup?.();
  dialog.dataset.dialogBound = "true";

  // Every button that opens it (the phone bar's and the desktop filter bar's)
  // and the aspect chips, which open it at one facet.
  const toggles = [
    toggle,
    ...document.querySelectorAll<HTMLButtonElement>(
      `button[data-catalog-filter-toggle][aria-controls="${dialogId}"]`,
    ),
  ].filter((button, index, all) => all.indexOf(button) === index);
  const aspectLinks = [
    ...document.querySelectorAll<HTMLAnchorElement>("a[data-catalog-aspect]"),
  ];
  let opener: HTMLElement = toggle;
  // A sidebar is a dialog on phones only; a filter drawer is one at every width.
  const mobile = window.matchMedia(
    dialog.dataset.catalogDialog === "drawer" ? "all" : "(max-width: 1023px)",
  );
  let previousBodyOverflow = document.body.style.overflow;
  const backgroundInertStates = new Map<HTMLElement, boolean>();

  const isOpen = () => mobile.matches && !dialog.classList.contains("hidden");
  const setBackgroundInert = (inert: boolean) => {
    if (!inert) {
      backgroundInertStates.forEach((wasInert, element) => {
        element.inert = wasInert;
      });
      backgroundInertStates.clear();
      return;
    }

    let branch = dialog;
    while (branch.parentElement) {
      const parent = branch.parentElement;
      Array.from(parent.children).forEach((sibling) => {
        if (!(sibling instanceof HTMLElement) || sibling === branch) return;
        if (!backgroundInertStates.has(sibling)) {
          backgroundInertStates.set(sibling, sibling.inert);
        }
        sibling.inert = true;
      });
      if (parent === document.body) break;
      branch = parent;
    }
  };
  const focusable = () =>
    [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
      (element) =>
        !element.hasAttribute("disabled") &&
        element.getAttribute("aria-hidden") !== "true",
    );

  const syncSemantics = () => {
    if (mobile.matches) {
      const open = isOpen();
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-hidden", String(!open));
      dialog.inert = !open;
      setBackgroundInert(open);
      toggles.forEach((button) => button.setAttribute("aria-expanded", String(open)));
    } else {
      setBackgroundInert(false);
      dialog.inert = false;
      dialog.removeAttribute("role");
      dialog.removeAttribute("aria-modal");
      dialog.removeAttribute("aria-hidden");
      toggles.forEach((button) => button.setAttribute("aria-expanded", "false"));
      document.body.style.overflow = previousBodyOverflow;
    }
  };

  const openDialog = (event?: Event) => {
    if (!mobile.matches) return;
    if (event?.currentTarget instanceof HTMLElement) opener = event.currentTarget;
    dialog.classList.remove("hidden");
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (historyState()[CATALOG_FILTER_HISTORY_KEY] !== true) {
      history.pushState(
        { ...historyState(), [CATALOG_FILTER_HISTORY_KEY]: true },
        "",
        window.location.href,
      );
    }
    syncSemantics();
    close.focus();
  };

  const closeDialog = ({
    restoreFocus = true,
    syncHistory = true,
  }: {
    restoreFocus?: boolean;
    syncHistory?: boolean;
  } = {}) => {
    if (!mobile.matches) return;
    dialog.classList.add("hidden");
    document.body.style.overflow = previousBodyOverflow;
    syncSemantics();
    if (restoreFocus) (opener.isConnected ? opener : toggle).focus();
    if (
      syncHistory &&
      historyState()[CATALOG_FILTER_HISTORY_KEY] === true
    ) {
      history.back();
    }
  };

  const handleClose = () => closeDialog();
  /** An aspect chip: open the sheet with that facet's group open and in view. */
  const handleAspect = (event: MouseEvent) => {
    const link = event.currentTarget as HTMLAnchorElement;
    const group = document.getElementById(decodeURIComponent(link.hash.slice(1)));
    if (!mobile.matches || !group || !dialog.contains(group)) return;
    event.preventDefault();
    openDialog(event);
    if (group instanceof HTMLDetailsElement) group.open = true;
    group.scrollIntoView({ block: "start" });
    group.querySelector<HTMLElement>("summary")?.focus();
  };
  const handleDialogClick = (event: MouseEvent) => {
    const target = event.target;
    // A link that handled itself in place (a facet's "See more") keeps the sheet open.
    if (event.defaultPrevented || !(target instanceof Element)) return;
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (
      link &&
      mobile.matches &&
      historyState()[CATALOG_FILTER_HISTORY_KEY] === true
    ) {
      event.preventDefault();
      clearFilterHistoryMarker();
      window.location.replace(link.href);
      return;
    }
    if (target === dialog) closeDialog();
  };
  const handleDialogKeydown = (event: KeyboardEvent) => {
    if (!isOpen()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (event.key !== "Tab") return;
    const candidates = focusable();
    const first = candidates[0];
    const last = candidates.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const handlePopState = () => {
    if (isOpen()) closeDialog({ syncHistory: false });
  };
  const handleBreakpointChange = () => {
    if (!mobile.matches) {
      dialog.classList.add("hidden");
      document.body.style.overflow = previousBodyOverflow;
      clearFilterHistoryMarker();
    }
    syncSemantics();
  };

  toggles.forEach((button) => button.addEventListener("click", openDialog));
  aspectLinks.forEach((link) => link.addEventListener("click", handleAspect));
  close.addEventListener("click", handleClose);
  dialog.addEventListener("click", handleDialogClick);
  dialog.addEventListener("keydown", handleDialogKeydown);
  mobile.addEventListener("change", handleBreakpointChange);
  window.addEventListener("popstate", handlePopState);
  syncSemantics();

  runtimeWindow.__scaliusCatalogFilterCleanup = () => {
    toggles.forEach((button) => button.removeEventListener("click", openDialog));
    aspectLinks.forEach((link) => link.removeEventListener("click", handleAspect));
    close.removeEventListener("click", handleClose);
    dialog.removeEventListener("click", handleDialogClick);
    dialog.removeEventListener("keydown", handleDialogKeydown);
    mobile.removeEventListener("change", handleBreakpointChange);
    window.removeEventListener("popstate", handlePopState);
    setBackgroundInert(false);
    dialog.inert = false;
    document.body.style.overflow = previousBodyOverflow;
    dialog.removeAttribute("data-dialog-bound");
    delete runtimeWindow.__scaliusCatalogFilterCleanup;
  };
}

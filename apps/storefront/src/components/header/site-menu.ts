/**
 * The menu's behaviour (SiteMenu.astro). It opens without this file: its
 * buttons are `popovertarget`s and its levels `<details>`. Here it becomes the
 * phone's sheet (lib/sheet.ts), and on a computer a panel in its place that a
 * resting pointer opens too.
 */
import { closeSheet, openSheet } from "@/lib/sheet";

/** A pointer must rest on a name this long before its panel opens, and may leave it this long (Nielsen Norman's hover menus). */
const OPEN_AFTER = 300;
const CLOSE_AFTER = 500;
/** Along the list of categories the next one opens sooner, but never while the pointer is on its way to what is open. */
const NEXT_AFTER = 120;
/** Links without groups stand under each other up to this many, then in columns. */
const COLUMN = 10;

type MenuWindow = Window & { __siteMenu?: AbortController };

export function installSiteMenu(): void {
  const menu = document.querySelector<HTMLDialogElement>("#mobile-menu-panel");
  (window as MenuWindow).__siteMenu?.abort();
  if (!menu || typeof menu.showPopover !== "function") return;
  const abort = ((window as MenuWindow).__siteMenu = new AbortController());
  const { signal } = abort;
  const wide = window.matchMedia("(min-width: 64rem)");
  const openers = [...document.querySelectorAll<HTMLElement>("[data-menu-open]")];
  const branches = [...menu.querySelectorAll<HTMLDetailsElement>('[data-depth="0"] > li > .menu-branch')];
  const list = menu.querySelector<HTMLElement>('.menu-categories [data-depth="0"]');
  let timer = 0;
  let opener: HTMLElement | null = null;
  menu.dataset.live = "";

  const later = (task: (() => void) | null, after = 0) => {
    window.clearTimeout(timer);
    if (task) timer = window.setTimeout(task, after);
  };
  const expanded = (open: boolean) => openers.forEach((each) => each.setAttribute("aria-expanded", String(open && (each === opener || !wide.matches))));
  const isOpen = () => menu.matches(":popover-open");

  /** On a computer one branch is always open; what is in it needs no press. */
  const show = (branch: HTMLDetailsElement | undefined) => {
    if (!branch || (branch.open && branch.parentElement?.hasAttribute("data-on"))) return;
    branches.forEach((each) => {
      each.open = each === branch;
      each.parentElement?.toggleAttribute("data-on", each === branch);
    });
    branch.querySelectorAll("details").forEach((group) => (group.open = true));
    const inside = branch.querySelectorAll('[data-depth="1"] > li').length;
    menu.style.setProperty("--menu-groups", String(Math.min(4, branch.querySelectorAll('[data-depth="1"] > li > details').length || Math.ceil(inside / COLUMN))));
    if (isOpen()) fit();
  };

  /** The panel is as high as the longer of the two, the list or what stands beside it, and never past the end of the page. */
  const fit = () => {
    if (!opener) return;
    const beside = menu.querySelector<HTMLElement>("[data-on] > .menu-branch > .menu-level");
    menu.style.setProperty("--menu-high", "0px");
    menu.style.setProperty("--menu-high", `${Math.max(list?.scrollHeight ?? 0, beside?.scrollHeight ?? 0) + 2}px`);
    const box = opener.getBoundingClientRect();
    const page = document.documentElement.clientWidth;
    const start = document.dir === "rtl" ? page - box.right : box.left;
    menu.style.setProperty("--menu-start", `${Math.round(Math.max(0, Math.min(start, page - 16 - menu.offsetWidth)))}px`);
  };

  const openPanel = (from: HTMLElement) => {
    later(null);
    if (isOpen() && opener === from) return;
    if (isOpen()) menu.hidePopover();
    opener = from;
    const only = from.dataset.menuName;
    menu.toggleAttribute("data-only", only !== undefined);
    const branch = only === undefined
      ? branches.find((each) => each.querySelector("[aria-current], [data-current]")) ?? branches[0]
      : branches.find((each) => each.querySelector("summary > span")?.textContent === only);
    show(branch);
    menu.style.setProperty("--menu-top", `${Math.round((from.closest(".hdr-row, .hdr") ?? from).getBoundingClientRect().bottom)}px`);
    // A dialog takes the focus as it opens: a pointer's stays where it was, the keyboard's is led in by its press. With its
    // button named, Tab goes from there into the panel.
    const held = document.activeElement;
    menu.showPopover({ source: from });
    if (held instanceof HTMLElement && held !== document.body) held.focus({ preventScroll: true });
    else (document.activeElement as HTMLElement | null)?.blur();
    fit();
    expanded(true);
  };

  for (const each of openers) {
    each.setAttribute("aria-expanded", "false");
    each.addEventListener("click", (event) => {
      event.preventDefault();
      if (!wide.matches) {
        opener = each;
        branches.forEach((branch) => (branch.open = false));
        openSheet(menu, { onClose: () => expanded(false) });
        expanded(true);
        return;
      }
      const hovered = each.dataset.hovered !== undefined;
      delete each.dataset.hovered;
      // A press where a resting pointer opened it a moment ago keeps it.
      if (isOpen() && opener === each && !hovered) return menu.hidePopover();
      openPanel(each);
      if (event.detail === 0) (menu.querySelector<HTMLElement>("[data-on] > details > .menu-level a") ?? list?.querySelector("a"))?.focus();
    }, { signal });
    each.addEventListener("pointerenter", (event) => {
      if (event.pointerType !== "mouse" || !wide.matches) return;
      later(() => { each.dataset.hovered = ""; openPanel(each); window.setTimeout(() => delete each.dataset.hovered, 400); }, OPEN_AFTER);
    }, { signal });
    each.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "mouse" && wide.matches) later(isOpen() ? () => menu.hidePopover() : null, CLOSE_AFTER);
    }, { signal });
  }

  menu.addEventListener("pointerenter", () => { if (isOpen()) later(null); }, { signal });
  menu.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse" && isOpen()) later(() => menu.hidePopover(), CLOSE_AFTER); }, { signal });
  menu.addEventListener("toggle", (event) => { if (event.target === menu && (event as ToggleEvent).newState === "closed" && !menu.open) expanded(false); }, { signal });

  menu.addEventListener("pointermove", (event) => {
    if (!isOpen() || event.pointerType !== "mouse" || menu.hasAttribute("data-only")) return;
    const summary = (event.target as Element).closest?.("summary");
    const branch = summary?.parentElement as HTMLDetailsElement | undefined;
    if (!branch || branch.open || !branches.includes(branch)) return later(null);
    const towards = document.dir === "rtl" ? -event.movementX : event.movementX;
    if (towards <= Math.abs(event.movementY)) later(() => show(branch), NEXT_AFTER);
  }, { signal });

  menu.addEventListener("click", (event) => {
    const target = event.target as Element;
    const back = target.closest("[data-menu-back]");
    if (back) {
      const branch = back.closest("details")!;
      const level = back.parentElement!;
      branch.dataset.leaving = "";
      void Promise.allSettled(level.getAnimations().map((animation) => animation.finished)).then(() => {
        delete branch.dataset.leaving;
        branch.open = false;
        branch.querySelector("summary")?.focus();
      });
      return;
    }
    const summary = target.closest("summary");
    if (!summary) return;
    const branch = summary.parentElement as HTMLDetailsElement;
    if (wide.matches) {
      event.preventDefault();
      // What is in it shows already, so a press asks for its own page.
      if (branches.includes(branch) && branch.open && (event as MouseEvent).detail > 0) return branch.querySelector<HTMLElement>("a.menu-whole")?.click();
      show(branch);
      if ((event as MouseEvent).detail === 0) branch.querySelector<HTMLElement>(".menu-level a")?.focus();
    } else if (!branch.open) {
      requestAnimationFrame(() => branch.querySelector<HTMLElement>("[data-menu-back]")?.focus({ preventScroll: true }));
    }
  }, { signal });

  // Up and down walk the links that show; the start and end keys lead out of a level and into it.
  menu.addEventListener("keydown", (event) => {
    if (!wide.matches || !["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(event.key)) return;
    const here = document.activeElement as HTMLElement | null;
    const level = here?.closest<HTMLElement>(".menu-level");
    const into = event.key === (document.dir === "rtl" ? "ArrowLeft" : "ArrowRight");
    let next: HTMLElement | null | undefined;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const items = [...(level ?? menu).querySelectorAll<HTMLElement>(level ? "a" : '[data-depth="0"] > li > a, [data-depth="0"] > li > details > summary')].filter((item) => item.offsetParent !== null);
      next = items[items.indexOf(here!) + (event.key === "ArrowDown" ? 1 : -1)];
    } else if (into && !level) next = here?.parentElement?.querySelector<HTMLElement>(".menu-level a");
    else if (!into && level && !menu.hasAttribute("data-only")) next = level.parentElement?.querySelector("summary");
    if (!next) return;
    event.preventDefault();
    next.focus();
    if (next.localName === "summary") show(next.parentElement as HTMLDetailsElement);
  }, { signal });

  wide.addEventListener("change", () => {
    closeSheet(menu);
    if (isOpen()) menu.hidePopover();
    branches.forEach((branch) => { branch.open = false; branch.parentElement?.removeAttribute("data-on"); });
  }, { signal });
}

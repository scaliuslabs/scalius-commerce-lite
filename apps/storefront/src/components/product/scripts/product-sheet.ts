/**
 * A product over its list, as a restaurant's menu opens a dish: the product's
 * own page, read when its row is pressed, stands in a sheet (lib/sheet.ts)
 * with its own address; Back, the cross or a press beside it lead back to the
 * same place of the list. It opens at once with what the row already shows,
 * the choices follow. The row stays a plain link: without this script, in a
 * new tab, or when anything here fails, the page itself opens.
 *
 * For goods with few facts; what is compared by its facts opens as a page
 * (the card decides: `data-product-sheet`, whose value is the word of the cross).
 */
import "@/styles/sheet.css";
import "./product-sheet.css";
import { closeSheet, openSheet } from "@/lib/sheet";
import { productViewed } from "@/lib/buyer-events/product-viewed";

const SVG = "http://www.w3.org/2000/svg";

/** The pages read, by address: a second look opens whole. */
const pages = new Map<string, Promise<HTMLElement | null>>();

/** The product's part of its page, its stylesheets already in this one; null when a sheet cannot show it. */
async function read(href: string): Promise<HTMLElement | null> {
  const response = await fetch(href, { headers: { Accept: "text/html" } });
  if (!response.ok) return null;
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const container = page.querySelector<HTMLElement>("[data-sx-product-container]");
  const product = container?.querySelector("[data-product-page]");
  if (!container || !product) return null;
  const here = new Set([...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map((link) => link.href));
  const styles = new Set([...document.querySelectorAll("style")].map((style) => style.textContent));
  const coming: Array<Promise<unknown>> = [];
  for (const sheet of page.querySelectorAll<HTMLElement>('link[rel="stylesheet"], style')) {
    if (sheet instanceof HTMLLinkElement ? here.has(sheet.href) : styles.has(sheet.textContent)) continue;
    const own = document.importNode(sheet, true);
    if (own instanceof HTMLLinkElement) coming.push(new Promise((done) => { own.onload = own.onerror = done; }));
    document.head.append(own);
  }
  await Promise.all(coming);
  // The page's own sections, its shelves and the way up stay on the page: the list is right behind.
  container.replaceChildren(product, ...[...container.children].filter((part) => part.matches('script[type="application/json"], form')));
  for (const part of container.querySelectorAll(".product-path, .product-shelf")) part.remove();
  container.removeAttribute("class");
  container.classList.add("product-container");
  return container;
}

/** The row's own name of it: the link may be its plus. */
const nameOf = (link: HTMLAnchorElement) => (link.closest("[data-product]")?.querySelector(".product-card-name") ?? link).textContent?.trim() ?? "";

/** What the row already says of it: its photo, name and price, where the product will have them. */
function preview(link: HTMLAnchorElement): HTMLElement {
  const row = link.closest<HTMLElement>("[data-product]");
  const box = document.createElement("div");
  box.className = "product-sheet-preview";
  box.setAttribute("aria-busy", "true");
  const photo = row?.querySelector<HTMLImageElement>("img");
  if (photo) {
    const image = new Image();
    image.src = photo.currentSrc || photo.src;
    image.alt = "";
    const table = document.createElement("div");
    table.className = "photo-table";
    table.append(image);
    box.append(table);
  }
  const name = document.createElement("p");
  name.className = "type-product";
  name.textContent = nameOf(link);
  box.append(name);
  return box;
}

export async function openProductSheet(link: HTMLAnchorElement): Promise<void> {
  const { href } = link;
  // One buy form on a page: from a product's own page (its shelves) its neighbour opens as a page.
  if (document.querySelector("[data-sx-product-container]")) return location.assign(href);
  const dialog = document.createElement("dialog");
  dialog.id = "product-sheet";
  dialog.className = "sheet product-sheet";
  dialog.dataset.side = "foot";
  dialog.setAttribute("aria-label", nameOf(link));
  const cross = document.createElement("button");
  cross.type = "button";
  cross.className = "button-icon product-sheet-close";
  cross.dataset.sheetClose = "";
  cross.setAttribute("aria-label", link.dataset.productSheet ?? "");
  const middle = document.createElement("div");
  middle.className = "sheet-middle";
  middle.append(preview(link));
  const svg = document.createElementNS(SVG, "svg");
  for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", class: "size-6", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "aria-hidden": "true" })) svg.setAttribute(name, value);
  const lines = document.createElementNS(SVG, "path");
  lines.setAttribute("d", "M18 6 6 18M6 6l12 12");
  svg.append(lines);
  cross.append(svg);
  dialog.append(cross, middle);
  document.body.append(dialog);

  const title = document.title;
  let added: Event | null = null;
  // One movement after the other: the sheet goes, then the cart answers.
  const confirm = (event: Event) => {
    event.stopImmediatePropagation();
    added = event;
    closeSheet(dialog);
  };
  document.addEventListener("open-cart", confirm, { capture: true });
  openSheet(dialog, {
    href,
    onClose() {
      document.removeEventListener("open-cart", confirm, { capture: true });
      dialog.remove();
      document.title = title;
      // Where the cart's bar stands under the list (CartBar.astro), it is the answer: the buyer goes on choosing.
      const bar = document.querySelector<HTMLElement>("[data-cart-bar]:not([hidden])");
      if (added && !(bar && getComputedStyle(bar).display !== "none")) document.dispatchEvent(new CustomEvent("open-cart", { detail: (added as CustomEvent).detail }));
    },
  });

  if (!pages.has(href)) pages.set(href, read(href).catch(() => null));
  const [product, { init }, { initGallery }] = await Promise.all([pages.get(href)!, import("./product-controller"), import("./gallery")]);
  if (!dialog.isConnected) return;
  if (!product) return location.replace(href);
  // Its own copy: the page read stays as it came.
  const shown = document.importNode(product, true);
  middle.replaceChildren(shown);
  document.title = shown.dataset.productName ?? title;
  init();
  for (const gallery of shown.querySelectorAll<HTMLElement>("[data-product-gallery]")) initGallery(gallery);
  if (shown.querySelector("[data-video-facade]")) void import("./video-facade").then(({ bindVideoFacades }) => bindVideoFacades());
  if (shown.querySelector("[data-sx-quantity-prices]")) void import("./buyer-quantity-prices").then(({ installBuyerQuantityPrices }) => installBuyerQuantityPrices());
  productViewed(shown);
}

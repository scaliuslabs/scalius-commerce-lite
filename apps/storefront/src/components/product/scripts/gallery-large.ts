/**
 * The product's photos over the whole screen (ProductGallery.astro's dialog),
 * loaded on the first press on a photo: a sheet like every other (lib/sheet.ts:
 * Back, Escape and its cross close it, the page behind it stands still), with
 * the zoom of two fingers (product-photo-gestures.ts), arrows and, from three
 * photos on, the small ones at its foot.
 */
import { formatCount } from "@/lib/store-time-zone";
import { openSheet } from "@/lib/sheet";
import { bindPhotoGestures } from "./product-photo-gestures";

const STRIP_FROM = 3;

let shown: { photos: HTMLElement[]; at: number } = { photos: [], at: 0 };
let zoom: { reset(): void } | null = null;

export function openLargePhotos(dialog: HTMLDialogElement, photos: HTMLElement[], at: number, onClose: (photo: HTMLElement) => void): void {
  const part = <T extends Element = HTMLElement>(name: string) => dialog.querySelector<T>(`[data-large-${name}]`)!;
  const [picture, place, strip] = [part<HTMLImageElement>("photo"), part("place"), part("strip")];
  const steps = [...dialog.querySelectorAll<HTMLButtonElement>("[data-large-step]")];
  const show = (next: number) => {
    const photo = shown.photos[next];
    const small = photo?.querySelector("img");
    if (!small) return;
    shown.at = next;
    zoom?.reset();
    // What the page already has stands there at once; the large file takes its place when it has come.
    const file = photo!.querySelector("a")!.href;
    picture.src = small.currentSrc || small.src;
    picture.alt = small.alt;
    const large = new Image();
    large.src = file;
    void large.decode().then(() => { if (shown.photos[shown.at] === photo) picture.src = file; }, () => undefined);
    const total = shown.photos.length;
    place.textContent = total > 1 ? (place.dataset.template ?? "").replace("{position}", formatCount(next + 1)).replace("{total}", formatCount(total)) : "";
    for (const step of steps) step.disabled = !shown.photos[next + Number(step.dataset.largeStep)];
    [...strip.children].forEach((thumb, index) => {
      if (index === next) thumb.setAttribute("aria-current", "true");
      else thumb.removeAttribute("aria-current");
    });
    // The strip alone scrolls.
    const thumb = strip.children[next];
    if (thumb) {
      const [a, b] = [thumb.getBoundingClientRect(), strip.getBoundingClientRect()];
      strip.scrollBy({ left: (a.left + a.right - b.left - b.right) / 2, behavior: "instant" });
    }
  };
  const turn = (by: number) => show(shown.at + by);
  if (!zoom) {
    zoom = bindPhotoGestures(dialog, part("stage"), picture, new AbortController().signal, turn);
    for (const step of steps) step.addEventListener("click", () => turn(Number(step.dataset.largeStep)));
    strip.addEventListener("click", (event) => {
      const index = [...strip.children].indexOf((event.target as Element).closest("button")!);
      if (index >= 0) show(index);
    });
  }
  shown = { photos, at };
  strip.replaceChildren(...(photos.length < STRIP_FROM ? [] : photos.map((photo) => {
    const small = photo.querySelector("img")!;
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "gallery-thumb photo-table";
    thumb.setAttribute("aria-label", photo.querySelector("a")?.getAttribute("aria-label") ?? small.alt);
    const image = new Image(56, 56);
    image.className = "photo";
    image.alt = "";
    // The smallest rendition the photo has.
    image.src = small.srcset.split(" ")[0] || small.src;
    thumb.append(image);
    return thumb;
  })));
  openSheet(dialog, { onClose: () => onClose(shown.photos[shown.at]!) });
  show(at);
}

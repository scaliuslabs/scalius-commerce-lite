/**
 * What the product's photos (ProductGallery.astro) need a script for. The
 * list itself is swiped by the browser. Here: the photos follow the choice
 * (`product-photos`, product-controller.ts), the small ones and the arrows
 * lead to a photo, a pointer that rests on it sees it twice as large, and a
 * press opens the large view (gallery-large.ts, loaded then).
 *
 * Nothing here ever moves the page: only the list and the strip scroll.
 */
import { photosForChoice } from "../lib/choice-photos";
import { LISTED_PHOTOS } from "../lib/gallery-listed";
import { formatCount } from "@/lib/store-time-zone";
import { stopVideoFacade } from "./video-facade";

/** The photos of the SKUs a choice still allows, "" for one without a photo of its own. */
type ProductPhotosEvent = CustomEvent<{ allowed: readonly string[] }>;
const PRODUCT_PHOTOS_EVENT = "product-photos";

/** The longest a change waits for the next photo; until then the last one stays. */
const WAIT_FOR_PHOTO = 500;
/** A pointer that only passes changes nothing: it must rest this long on a small photo, and on the photo to see it large (ms). */
const REST = { thumb: 160, zoom: 300 };
/** After the strip has moved under a resting pointer, this much of a move means the hand again (px). */
const HAND_MOVES = 4;

/** Resolves once the photo can be drawn whole, or fails, or `WAIT_FOR_PHOTO` is over. */
function ready(image: HTMLImageElement | null): Promise<unknown> {
  if (!image) return Promise.resolve();
  image.loading = "eager";
  return Promise.race([image.decode().catch(() => undefined), new Promise((done) => setTimeout(done, WAIT_FOR_PHOTO))]);
}

export function initGallery(root: HTMLElement): void {
  const track = root.querySelector<HTMLElement>("[data-gallery-track]");
  if (!track) return;
  const strip = root.querySelector<HTMLElement>("[data-gallery-strip]");
  const idsOf = (name: "order" | "owned") => (root.dataset[name] ?? "").split(" ");
  const [order, owned] = [idsOf("order"), new Set(idsOf("owned").filter(Boolean))];
  const photos = new Map([...track.querySelectorAll<HTMLElement>("[data-gallery-photo]")].map((photo) => [photo.dataset.galleryPhoto!, photo]));
  const thumbs = new Map([...(strip?.children ?? [])].map((thumb) => [(thumb as HTMLElement).dataset.galleryThumbnail!, thumb as HTMLButtonElement]));
  const dots = root.querySelectorAll<HTMLElement>("[data-dot]");
  const steps = root.querySelectorAll<HTMLButtonElement>("[data-gallery-step]");
  /** The computer's layout (ProductGallery.astro): by the room of the product, which a sheet over a list has less of. */
  const wide = () => (root.closest<HTMLElement>(".product-container") ?? document.documentElement).clientWidth >= 1008;
  /** The small ones stand upright at the photo's side. */
  const upright = () => wide() && (root.dataset.photos === "left" || root.dataset.photos === "right");
  const rtl = () => getComputedStyle(root).direction === "rtl";
  const smooth = (): ScrollBehavior => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
  const shown = () => [...track.children].filter((photo) => !(photo as HTMLElement).hidden) as HTMLElement[];
  const current = () => track.querySelector<HTMLElement>(":scope > [data-current]:not([hidden])") ?? shown()[0]!;
  const image = (photo: HTMLElement | undefined) => photo?.querySelector("img") ?? null;
  let turn = 0;

  /** Marks the photo in view: its small one, the arrows at the ends, a video left behind stops. */
  const mark = (photo: HTMLElement) => {
    const was = current();
    if (was !== photo) stopVideoFacade(was);
    for (const each of photos.values()) each.toggleAttribute("data-current", each === photo);
    for (const [id, thumb] of thumbs) {
      if (id === photo.dataset.galleryPhoto) thumb.setAttribute("aria-current", "true");
      else thumb.removeAttribute("aria-current");
    }
    for (const dot of dots) dot.toggleAttribute("data-on", dot.dataset.dot === photo.dataset.galleryPhoto);
    const list = shown();
    for (const step of steps) step.hidden = !list[list.indexOf(photo) + Number(step.dataset.galleryStep)];
  };

  /** How far an item's start stands from its list's. */
  const away = (item: Element) => {
    const [a, b] = [item.getBoundingClientRect(), track.getBoundingClientRect()];
    return rtl() ? a.right - b.right : a.left - b.left;
  };
  // A press names its photo; a finger or a wheel takes the list over, and then the photo nearest to its start counts.
  let named: HTMLElement | null = null;
  const release = () => { named = null; };
  for (const type of ["pointerdown", "wheel", "touchstart"]) track.addEventListener(type, release, { passive: true });
  let frame = 0;
  track.addEventListener("scroll", () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      const list = shown();
      const end = track.scrollWidth - track.clientWidth - Math.abs(track.scrollLeft) < 2;
      mark(named ?? (end && track.scrollWidth > track.clientWidth ? list.at(-1)! : list.reduce((best, each) => (Math.abs(away(each)) < Math.abs(away(best)) ? each : best))));
    });
  }, { passive: true });

  /**
   * To a photo. Always to a place, never by an amount: a list that stops at every photo (`scroll-snap-stop`, for a
   * finger) stops a move by an amount at the next one, and the sixth small photo would show the second large one.
   */
  const to = (photo: Element, behavior: ScrollBehavior) => track.scrollTo({ left: track.scrollLeft + away(photo), behavior });

  /** Shows a photo, once it can be drawn: it takes the last one's place, nothing slides by. */
  const go = async (photo: HTMLElement | undefined) => {
    if (!photo) return;
    const mine = ++turn;
    named = photo;
    mark(photo);
    await ready(image(photo));
    if (mine === turn) to(photo, root.dataset.photos === "slider" ? smooth() : "instant");
  };
  // A photo that is half in sight counts as seen for a browser, and the keyboard would stand on one that is cut off.
  track.addEventListener("focusin", (event) => {
    const link = event.target as Element;
    if (link.matches(":focus-visible")) void go(link.closest<HTMLElement>("[data-gallery-photo]") ?? undefined);
  });
  for (const step of steps) step.addEventListener("click", () => {
    const list = shown();
    const next = list[list.indexOf(current()) + Number(step.dataset.galleryStep)];
    void go(next);
    const thumb = next && thumbs.get(next.dataset.galleryPhoto!);
    if (thumb) giveWay(thumb);
  });

  // ── The choice ──
  let allowedNow = "";
  /** The photos the choice allows, its own first, numbered anew. */
  const choose = async (allowed: readonly string[]) => {
    const key = [...new Set(allowed)].sort().join(" ");
    if (key === allowedNow) return;
    allowedNow = key;
    const next = photosForChoice(order, owned, new Set(allowed));
    const unchanged = next.length === shown().length && next.every((id) => !photos.get(id)!.hidden);
    const own = allowed.length > 0 && new Set(allowed).size === 1 && allowed[0] ? photos.get(allowed[0]) : undefined;
    // The photo in view stays when the choice still allows it and has none of its own.
    const target = own ?? (next.includes(current().dataset.galleryPhoto!) ? current() : photos.get(next[0]!)!);
    if (unchanged && target === current()) return;
    const mine = ++turn;
    named = target;
    await ready(image(target));
    if (mine !== turn) return;
    for (const list of [photos, thumbs]) for (const [id, each] of list) each.hidden = !next.includes(id);
    for (const dot of dots) dot.hidden = !next.includes(dot.dataset.dot!);
    track.prepend(...next.map((id) => photos.get(id)!));
    if (thumbs.size > 0) strip!.prepend(...next.map((id) => thumbs.get(id)!));
    next.forEach((id, at) => {
      const photo = photos.get(id)!;
      photo.dataset.at = `${formatCount(at + 1)}/${formatCount(next.length)}`;
      photo.toggleAttribute("data-more", at >= LISTED_PHOTOS);
    });
    root.dataset.total = String(next.length);
    root.toggleAttribute("data-odd", Math.min(next.length, LISTED_PHOTOS) % 2 === 1);
    mark(target);
    to(target, "instant");
    strip?.scrollTo({ left: 0, top: 0, behavior: "instant" });
    ends();
  };
  window.addEventListener(PRODUCT_PHOTOS_EVENT, (event) => void choose((event as ProductPhotosEvent).detail.allowed));

  // ── The small ones ──
  const span = (item: Element) => {
    const [a, b] = [item.getBoundingClientRect(), strip!.getBoundingClientRect()];
    return upright() ? [a.top - b.top, a.bottom - b.bottom] as const : rtl() ? [b.right - a.right, b.left - a.left] as const : [a.left - b.left, a.right - b.right] as const;
  };
  const stripStep = () => {
    const [a, b] = [...thumbs.values()].filter((thumb) => !thumb.hidden).map((thumb) => span(thumb)[0]);
    return Math.abs((b ?? 0) - (a ?? 0));
  };
  const slide = (by: number) => strip!.scrollBy({ [upright() ? "top" : "left"]: upright() || !rtl() ? by : -by, behavior: smooth() });
  /** The strip gives way by one step where the small photo's neighbour is cut or hidden; true when it moved. */
  const giveWay = (thumb: Element): boolean => {
    const beside = (way: "nextElementSibling" | "previousElementSibling") => {
      let each = thumb[way] as HTMLElement | null;
      while (each?.hidden) each = each[way] as HTMLElement | null;
      return each;
    };
    const [next, before] = [beside("nextElementSibling"), beside("previousElementSibling")];
    const by = next && span(next)[1] > 1 ? 1 : before && span(before)[0] < -1 ? -1 : 0;
    if (by) slide(by * stripStep());
    return by !== 0;
  };
  const ends = () => {
    if (!strip) return;
    const [at, room] = upright() ? [strip.scrollTop, strip.scrollHeight - strip.clientHeight] : [Math.abs(strip.scrollLeft), strip.scrollWidth - strip.clientWidth];
    strip.parentElement!.toggleAttribute("data-more", room >= 2);
    for (const step of root.querySelectorAll<HTMLButtonElement>("[data-strip-step]")) step.disabled = Number(step.dataset.stripStep) < 0 ? at < 2 : room - at < 2;
  };
  if (strip) {
    const thumbOf = (target: EventTarget | null) => (target as Element | null)?.closest<HTMLButtonElement>("[data-gallery-thumbnail]") ?? null;
    const photoOf = (thumb: HTMLElement) => photos.get(thumb.dataset.galleryThumbnail!);
    let pointed: Element | null = null;
    let rests: [x: number, y: number] | null = null;
    let timer = 0;
    strip.addEventListener("click", (event) => {
      const thumb = thumbOf(event.target);
      if (!thumb) return;
      void go(photoOf(thumb));
      if (event.detail === 0 || !matchMedia("(hover: hover)").matches) giveWay(thumb);
    });
    // The hand must move on purpose: what the strip slides under a resting pointer is not pointed at.
    strip.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "mouse" || (rests && Math.hypot(event.clientX - rests[0], event.clientY - rests[1]) < HAND_MOVES)) return;
      rests = null;
      const thumb = thumbOf(event.target);
      if (!thumb || thumb === pointed) return;
      pointed = thumb;
      image(photoOf(thumb))?.setAttribute("loading", "eager");
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        void go(photoOf(thumb));
        if (giveWay(thumb)) rests = [event.clientX, event.clientY];
      }, REST.thumb);
    });
    strip.addEventListener("pointerleave", () => {
      clearTimeout(timer);
      pointed = null;
    });
    strip.addEventListener("keydown", (event) => {
      const thumb = thumbOf(event.target);
      const list = [...thumbs.values()].filter((each) => !each.hidden).sort((a, b) => span(a)[0] - span(b)[0]);
      const at = thumb ? list.indexOf(thumb) : -1;
      const back = rtl() ? "ArrowRight" : "ArrowLeft";
      const to = event.key === "Home" ? 0 : event.key === "End" ? list.length - 1
        : event.key === "ArrowUp" || event.key === back ? at - 1 : /^Arrow/.test(event.key) ? at + 1 : -1;
      if (at < 0 || !list[to]) return;
      event.preventDefault();
      list[to].focus({ preventScroll: true });
      void go(photoOf(list[to]));
      const [start, end] = span(list[to]);
      if (start < 0 || end > 0) slide(start < 0 ? start : end);
    });
    for (const step of root.querySelectorAll<HTMLElement>("[data-strip-step]")) step.addEventListener("click", () => {
      const whole = Math.max(1, Math.floor((upright() ? strip.clientHeight : strip.clientWidth) / stripStep()) - 1);
      slide(Number(step.dataset.stripStep) * whole * stripStep());
    });
    strip.addEventListener("scroll", ends, { passive: true });
    window.addEventListener("resize", ends);
    requestAnimationFrame(ends);
  }

  // ── Twice as large under a resting pointer ──
  if (matchMedia("(hover: hover) and (pointer: fine)").matches) {
    for (const photo of photos.values()) {
      const picture = image(photo);
      if (!picture || photo.dataset.mediaKind !== "image") continue;
      let timer = 0;
      let at = "";
      const point = (event: PointerEvent) => {
        const box = photo.getBoundingClientRect();
        at = `${((event.clientX - box.left) / box.width) * 100}% ${((event.clientY - box.top) / box.height) * 100}%`;
        if (photo.hasAttribute("data-zoomed")) return photo.style.setProperty("--at", at);
        clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (!wide()) return;
          photo.style.setProperty("--at", at);
          photo.dataset.zoomed = "";
          // A finer file takes its place once it is there.
          picture.sizes = `${Math.round(box.width * 2)}px`;
        }, REST.zoom);
      };
      photo.addEventListener("pointermove", (event) => { if (event.pointerType === "mouse") point(event); });
      photo.addEventListener("pointerleave", () => {
        clearTimeout(timer);
        delete photo.dataset.zoomed;
      });
    }
  }

  // ── The large view ──
  // Its script comes as the pointer or the keyboard comes near, so that a press opens it at once.
  for (const near of ["pointerover", "focusin"]) track.addEventListener(near, () => void import("./gallery-large").catch(() => undefined), { once: true, passive: true });
  root.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLElement>("[data-photo-open],[data-gallery-all]");
    if (!link || event.defaultPrevented || (event as MouseEvent).metaKey || (event as MouseEvent).ctrlKey || (event as MouseEvent).shiftKey) return;
    event.preventDefault();
    const pictures = shown().filter((photo) => photo.dataset.mediaKind === "image");
    const from = link.hasAttribute("data-gallery-all") ? pictures[0]! : link.closest<HTMLElement>("[data-gallery-photo]")!;
    link.setAttribute("aria-busy", "true");
    void import("./gallery-large")
      .then(({ openLargePhotos }) => openLargePhotos(root.querySelector<HTMLDialogElement>("[data-gallery-large]")!, pictures, pictures.indexOf(from), (photo) => {
        void go(photo);
        // One at a time: the photo seen last stands there now, so the keyboard stands on it, not on the one that slid away.
        if (link.hasAttribute("data-photo-open") && track.scrollWidth > track.clientWidth) photo.querySelector("a")!.focus({ preventScroll: true });
      }))
      // Its script did not come: the photo opens by itself, as without any.
      .catch(() => { location.href = (from.querySelector("a") as HTMLAnchorElement).href; })
      .finally(() => link.removeAttribute("aria-busy"));
  });

  // Once the page is there: the photos a choice or a swipe shows next, two at a time, fewer on a slow line, none where data is saved.
  const { saveData, effectiveType = "4g" } = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection ?? {};
  const most = saveData || effectiveType.includes("2g") ? 0 : effectiveType === "3g" ? 3 : 8;
  const warm = () => {
    const queue = [...shown().slice(1, 3), ...[...owned].map((id) => photos.get(id)!), ...shown().slice(3)].map(image).filter((each) => each !== null).slice(0, most);
    const next = async (): Promise<void> => {
      const picture = queue.shift();
      if (picture) await ready(picture).then(next);
    };
    void next();
    void next();
  };
  const idle = () => ("requestIdleCallback" in window ? requestIdleCallback(warm, { timeout: 3000 }) : setTimeout(warm, 200));
  if (document.readyState === "complete") idle();
  else window.addEventListener("load", idle, { once: true });
}

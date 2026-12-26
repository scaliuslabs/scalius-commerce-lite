// The product's photos: the count follows the swipe, the chosen SKU's photo
// comes first, a video plays in its place, and a photo opens large by a press
// or by two fingers. Without this the row still swipes and each photo is a
// link to its file.
import { defineIsland } from "@scalius/plugin-sdk/island";
import { photoZoom } from "../lib/photo-zoom";

export default defineIsland<{ skus: Record<string, number> }>((element, props, context) => {
  const track = element.querySelector<HTMLElement>("[data-track]");
  const words = element.querySelector<HTMLElement>("[data-words]");
  if (!track || !words) return;
  const count = element.querySelector<HTMLElement>("[data-count]");
  const stop = new AbortController();
  const { signal } = stop;
  const frames = () => [...track.children] as HTMLElement[];
  const places = frames().map((frame) => frame.dataset.at ?? "");
  const first = track.querySelector("img")?.sizes ?? "";
  const rest = track.querySelectorAll("img")[1]?.sizes ?? first;

  let tick = 0;
  const follow = () => {
    tick = 0;
    const at = Math.round(Math.abs(track.scrollLeft) / (track.clientWidth || 1));
    if (count) count.textContent = places[at] ?? places[0] ?? "";
  };
  track.addEventListener("scroll", () => { tick ||= requestAnimationFrame(follow); }, { passive: true, signal });

  const choose = (variantId: string | null | undefined) => {
    const index = variantId ? props?.skus[variantId] : undefined;
    const chosen = index === undefined ? null : track.querySelector<HTMLElement>(`[data-photo="${index}"]`);
    if (!chosen) return;
    if (chosen !== track.firstElementChild) {
      const others = frames().filter((frame) => frame !== chosen).sort((a, b) => Number(a.dataset.photo) - Number(b.dataset.photo));
      track.replaceChildren(chosen, ...others);
      frames().forEach((frame, at) => {
        frame.dataset.at = places[at];
        const image = frame.querySelector("img");
        if (image?.srcset) image.sizes = at === 0 ? first : rest;
      });
      const image = chosen.querySelector("img");
      if (image) image.loading = "eager";
      if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) image?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
    }
    track.scrollTo({ left: 0, behavior: "instant" });
    follow();
  };
  const unhear = context.product?.onChange((state) => choose(state.variantId));
  choose(context.product?.state()?.variantId);

  const zoom = photoZoom(element, () => frames().filter((frame) => frame.querySelector("[data-zoom] img")), words, signal);
  track.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>("a");
    const frame = link?.closest<HTMLElement>("[data-photo]");
    if (!link || !frame) return;
    event.preventDefault();
    if (link.hasAttribute("data-zoom")) { zoom.open(frame); return; }
    const video = document.createElement("video");
    Object.assign(video, { src: link.href, controls: true, playsInline: true, autoplay: true, poster: link.querySelector("img")?.currentSrc ?? "" });
    video.setAttribute("aria-label", link.getAttribute("aria-label") ?? "");
    link.replaceWith(video);
    video.focus({ preventScroll: true });
  }, { signal });

  // Two fingers on a photo of the page lift it into the large view, where the same two go on.
  let lifting = false;
  track.addEventListener("touchstart", (event) => {
    const frame = event.touches.length === 2 && event.target instanceof Element ? event.target.closest("[data-zoom]")?.closest<HTMLElement>("[data-photo]") : null;
    if (!frame) return;
    event.preventDefault();
    lifting = true;
    zoom.open(frame, event.touches);
  }, { passive: false, signal });
  track.addEventListener("touchmove", (event) => {
    if (!lifting) return;
    if (event.cancelable) event.preventDefault();
    zoom.move(event.touches);
  }, { passive: false, signal });
  const release = (event: TouchEvent) => {
    if (!lifting || event.touches.length > 1) return;
    lifting = false;
    zoom.release();
  };
  track.addEventListener("touchend", release, { signal });
  track.addEventListener("touchcancel", release, { signal });

  return () => {
    stop.abort();
    unhear?.();
    if (tick) cancelAnimationFrame(tick);
  };
});

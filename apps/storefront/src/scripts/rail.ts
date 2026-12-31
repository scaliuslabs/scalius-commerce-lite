// The arrows of a row that slides (components/ui/Rail.astro, and the cart's
// suggestions): only where a mouse or a trackpad points, since a finger needs
// none. Each arrow is there while its side still holds something.

/** Which arrow of a row still leads somewhere, and how high the middle of its photos is. */
function mark(rail: HTMLElement, track: HTMLElement): void {
  const [previous, next] = rail.querySelectorAll<HTMLElement>(".rail-arrow");
  const at = Math.abs(track.scrollLeft);
  previous!.hidden = at < 8;
  next!.hidden = at > track.scrollWidth - track.clientWidth - 8;
  const photo = track.querySelector("img, [data-empty]")?.getBoundingClientRect();
  const middle = photo?.height ? photo.top + photo.height / 2 - rail.getBoundingClientRect().top : track.offsetHeight / 2;
  rail.style.setProperty("--rail-middle", `${Math.round(middle)}px`);
}

/** Whole cards at a time, one of the old ones kept in sight, there in 280 ms whatever the way. */
function slide(track: HTMLElement, way: 1 | -1): void {
  const forward = getComputedStyle(track).direction === "rtl" ? -1 : 1;
  const [first, second] = [...track.children] as HTMLElement[];
  const card = second ? Math.abs(second.offsetLeft - first!.offsetLeft) : track.clientWidth;
  const from = Math.abs(track.scrollLeft);
  const to = Math.max(0, Math.min(track.scrollWidth - track.clientWidth, Math.round((from + way * Math.max(card, track.clientWidth * 0.8)) / card) * card));
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return void (track.scrollLeft = forward * to);
  const began = performance.now();
  track.style.scrollSnapType = "none";
  const step = (now: number) => {
    const done = Math.min(1, Math.max(0, now - began) / 280);
    track.scrollLeft = forward * (from + (to - from) * (1 - (1 - done) ** 3));
    if (done < 1) requestAnimationFrame(step);
    else track.style.removeProperty("scroll-snap-type");
  };
  requestAnimationFrame(step);
}

/** Gives every row that has none yet its arrows. */
export function startRails(within: ParentNode = document): void {
  if (!matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  within.querySelectorAll<HTMLElement>("[data-rail]:not([data-bound])").forEach((rail) => {
    const track = rail.querySelector<HTMLElement>("[data-h-rail]");
    if (!track) return;
    rail.dataset.bound = "";
    const again = () => mark(rail, track);
    track.addEventListener("scroll", again, { passive: true });
    // It is measured again when it changes its width, comes into sight, or holds more or less than before.
    new ResizeObserver(again).observe(track);
    new MutationObserver(again).observe(track, { childList: true });
    rail.addEventListener("click", (event) => {
      const way = (event.target as Element).closest<HTMLElement>("[data-way]")?.dataset.way;
      if (way) slide(track, way === "next" ? 1 : -1);
    });
    // The next photos are here when the pointer that comes near presses.
    rail.addEventListener("pointerenter", () => track.querySelectorAll<HTMLImageElement>('img[loading="lazy"]').forEach((image) => { image.loading = "eager"; }), { once: true });
  });
}

// The photos large, on the same light table: each flies out of its place on
// the page and back into it. Fingers pinch, pan, double tap and drag down; a
// mouse clicks and drags; keys move, zoom and close; Back closes. The view is
// made on the first opening from the photos the page already has.

const OPEN_MS = 280;
const CLOSE_MS = 200;
const EASE = "cubic-bezier(0.2, 0.7, 0.2, 1)";
const CLOSER = 2.5;
const CLOSEST = 5;
const TAP_MS = 300;
const HISTORY = "noorPhotos";

interface Point { x: number; y: number }
interface Pose extends Point { scale: number }
const REST: Pose = { scale: 1, x: 0, y: 0 };

const between = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const css = ({ scale, x, y }: Pose) => `translate(${x}px, ${y}px) scale(${scale})`;

/** The pose after a zoom to `scale` that leaves the spot under `at` where it is; `to` where the fingers have moved it. */
export function zoomAt(pose: Pose, scale: number, at: Point, to: Point = at): Pose {
  const grown = scale / pose.scale;
  return { scale, x: to.x - (at.x - pose.x) * grown, y: to.y - (at.y - pose.y) * grown };
}

/** The pose kept inside its window: an edge of the photo never leaves the edge of the screen. */
export function keepIn(pose: Pose, photo: { width: number; height: number }, room: { width: number; height: number }): Pose {
  const x = Math.max(0, (photo.width * pose.scale - room.width) / 2);
  const y = Math.max(0, (photo.height * pose.scale - room.height) / 2);
  return { scale: pose.scale, x: between(pose.x, -x, x), y: between(pose.y, -y, y) };
}

export interface PhotoZoom {
  open(frame: HTMLElement, fingers?: TouchList): void;
  /** Two fingers that began on the page go on here. */
  move(fingers: TouchList): void;
  release(): void;
}

/** `frames` are the page's photos in their order, each holding its link and picture; `words` the labels and the three icons. */
export function photoZoom(host: HTMLElement, frames: () => HTMLElement[], words: HTMLElement, signal: AbortSignal): PhotoZoom {
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  const root = document.documentElement;
  const dialog = document.createElement("dialog");
  const strip = document.createElement("ul");
  const place = document.createElement("p");
  /** The table under the photo: it clears as the photo comes and goes. */
  const ground = document.createElement("div");
  const icons = [...words.querySelectorAll("svg")];
  const button = (name: string, label: string | undefined, icon: number, press: () => void) => {
    const made = document.createElement("button");
    made.type = "button";
    made.className = `noor-round is-${name}`;
    made.setAttribute("aria-label", label ?? "");
    if (icons[icon]) made.append(icons[icon].cloneNode(true));
    made.addEventListener("click", press);
    return made;
  };
  const close = button("close", words.dataset.close, 0, () => shut());
  const previous = button("previous", words.dataset.previous, 1, () => step(-1));
  const next = button("next", words.dataset.next, 2, () => step(1));
  dialog.className = "noor-zoom";
  dialog.setAttribute("aria-label", words.dataset.view ?? "");
  ground.className = "noor-zoom-ground";
  place.className = "noor-zoom-place";
  place.setAttribute("aria-live", "polite");
  dialog.append(ground, strip, place, close, previous, next);

  let sources: HTMLElement[] = [];
  let photos: HTMLImageElement[] = [];
  let current = 0;
  let pose = REST;
  let open = false;
  let leaving = false;
  let pinch: { from: Pose; at: Point; apart: number } | null = null;
  let drag: { from: Pose; at: Point; way?: "pan" | "away" | "strip" } | null = null;
  /** The pose of a photo pinched out of the page, before the fingers moved. */
  let lifted: Pose | null = null;
  let lastTap = 0;

  const room = () => ({ width: strip.clientWidth, height: strip.clientHeight });
  const photo = () => photos[current]!;
  const size = () => ({ width: photo().offsetWidth, height: photo().offsetHeight });
  const centred = (x: number, y: number): Point => ({ x: x - window.innerWidth / 2, y: y - window.innerHeight / 2 });
  const middle = (fingers: TouchList) => centred((fingers[0]!.clientX + fingers[1]!.clientX) / 2, (fingers[0]!.clientY + fingers[1]!.clientY) / 2);
  const apart = (fingers: TouchList) => Math.hypot(fingers[0]!.clientX - fingers[1]!.clientX, fingers[0]!.clientY - fingers[1]!.clientY);
  const veil = (share: number) => { ground.style.opacity = String(between(share, 0, 1)); };

  const set = (to: Pose, moving = false) => {
    pose = to;
    const image = photo();
    image.style.transition = moving && !calm.matches ? `transform ${CLOSE_MS}ms ${EASE}` : "none";
    image.style.transform = to === REST ? "" : css(to);
    const closer = to.scale > 1.01;
    dialog.toggleAttribute("data-closer", closer);
    // A closer look asks for a larger file.
    if (closer) image.sizes = `${CLOSER * 100}vw`;
  };
  const settle = () => {
    veil(1);
    set(pose.scale <= 1.01 ? REST : keepIn(pose.scale > CLOSEST ? zoomAt(pose, CLOSEST, { x: 0, y: 0 }) : pose, size(), room()), true);
  };
  const toggle = (at: Point) => set(pose.scale > 1.01 ? REST : keepIn(zoomAt(REST, CLOSER, at), size(), room()), true);

  /** A photo is in one place: while it is large, its frame on the page is the empty table. */
  const lie = (index: number | null) => sources.forEach((source, at) => { source.querySelector("img")!.style.visibility = at === index ? "hidden" : ""; });
  const show = (index: number) => {
    if (index !== current) set(REST);
    current = index;
    lie(index);
    place.textContent = photos.length > 1 ? sources[index]!.dataset.at ?? "" : "";
    previous.disabled = index === 0;
    next.disabled = index === photos.length - 1;
    for (const near of [index - 1, index, index + 1]) if (photos[near]) photos[near].loading = "eager";
  };
  const slide = (index: number, smooth: boolean) => photos[index]?.parentElement?.scrollIntoView({ behavior: smooth && !calm.matches ? "smooth" : "instant", inline: "center", block: "nearest" });
  const step = (by: 1 | -1) => { set(REST, true); slide(between(current + by, 0, photos.length - 1), true); };

  /** Where the photo lies in its frame on the page, as a pose of the large one, and the part the frame cuts off. */
  const inPlace = (): { pose: Pose; clip: string } | null => {
    const frame = sources[current]!.getBoundingClientRect();
    const { width, height } = size();
    if (!frame.width || !width || !height) return null;
    const whole = getComputedStyle(sources[current]!.querySelector("img")!).objectFit !== "cover";
    const scale = (whole ? Math.min : Math.max)(frame.width / width, frame.height / height);
    const cut = (drawn: number, seen: number) => `${Math.max(0, (1 - seen / drawn) * 50)}%`;
    const now = photo().parentElement!.getBoundingClientRect();
    return {
      pose: { scale, x: frame.left + frame.width / 2 - now.left - now.width / 2, y: frame.top + frame.height / 2 - now.top - now.height / 2 },
      clip: `inset(${cut(height * scale, frame.height)} ${cut(width * scale, frame.width)})`,
    };
  };
  const fly = (out: boolean, done: () => void) => {
    const there = calm.matches || typeof photo().animate !== "function" ? null : inPlace();
    if (!there) return done();
    const away = { transform: css(there.pose), clipPath: there.clip };
    const here = { transform: css(pose), clipPath: "inset(0%)" };
    const timing = { duration: out ? OPEN_MS : CLOSE_MS, easing: EASE, fill: "backwards" } as const;
const clears = ground.animate(out ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: ground.style.opacity || 1 }, { opacity: 0 }], { ...timing, fill: "both" });
    const flight = photo().animate(out ? [away, here] : [here, away], timing);
    const land = () => { done(); clears.cancel(); };
    flight.addEventListener("finish", land, { once: true });
    flight.addEventListener("cancel", land, { once: true });
  };

  const build = () => {
    sources = frames();
    photos = sources.map((source) => {
      const small = source.querySelector("img")!;
      const large = small.cloneNode() as HTMLImageElement;
      const shape = (Number(small.getAttribute("width")) || small.naturalWidth) / (Number(small.getAttribute("height")) || small.naturalHeight) || 0.8;
      large.className = "";
      large.sizes = "100vw";
      large.loading = "lazy";
      large.removeAttribute("fetchpriority");
      large.draggable = false;
      large.style.setProperty("--shape", String(shape));
      return large;
    });
    strip.replaceChildren(...photos.map((image) => {
      const item = document.createElement("li");
      item.append(image);
      return item;
    }));
  };

  const gone = () => {
    lie(null);
    dialog.close();
    veil(1);
    leaving = false;
    sources[current]?.querySelector("a")?.focus({ preventScroll: true });
  };
  /** `back`: the Back button has already taken the page's own entry. */
  const shut = (back = false) => {
    if (!open || leaving) return;
    open = false;
    leaving = true;
    pinch = drag = lifted = null;
    root.style.removeProperty("overflow");
    // The page shows the photo the buyer looked at last, so it has a place to go back to.
    const frame = sources[current]!;
    const track = frame.parentElement!;
    if (track.scrollWidth > track.clientWidth + 1) track.scrollTo({ left: frame.offsetLeft - (track.firstElementChild as HTMLElement).offsetLeft, behavior: "instant" });
    const { top, bottom } = frame.getBoundingClientRect();
    if (bottom < 80 || top > window.innerHeight - 80) frame.scrollIntoView({ block: "center", behavior: "instant" });
    if (!back && (history.state as Record<string, unknown> | null)?.[HISTORY]) history.back();
    fly(false, gone);
  };

  const pinchFrom = (fingers: TouchList) => { drag = null; pinch = { from: pose, at: middle(fingers), apart: apart(fingers) || 1 }; };
  const pinchTo = (fingers: TouchList) => {
    if (!pinch || fingers.length < 2) return;
    set(zoomAt(pinch.from, between(pinch.from.scale * apart(fingers) / pinch.apart, 0.1, CLOSEST * 1.2), pinch.at, middle(fingers)));
    veil(lifted ? (pose.scale - lifted.scale) / Math.max(0.3, 1 - lifted.scale) : pose.scale * 2 - 1);
  };
  const pinchEnd = () => {
    if (!pinch) return;
    pinch = null;
    // Fingers that closed again, or barely opened, put the photo back.
    const back = lifted ? pose.scale < lifted.scale + (1 - lifted.scale) * 0.15 : pose.scale < 0.8;
    lifted = null;
    if (back) shut();
    else settle();
  };

  const on = <Name extends keyof HTMLElementEventMap>(target: HTMLElement, name: Name, run: (event: HTMLElementEventMap[Name]) => void, options: AddEventListenerOptions = {}) =>
    target.addEventListener(name, run, { signal, ...options });

  on(strip, "touchstart", (event) => {
    if (event.touches.length === 2) { event.preventDefault(); pinchFrom(event.touches); return; }
    if (event.touches.length === 1) drag = { from: pose, at: { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY } };
  }, { passive: false });
  on(strip, "touchmove", (event) => {
    if (pinch) { event.preventDefault(); pinchTo(event.touches); return; }
    if (!drag) return;
    const x = event.touches[0]!.clientX - drag.at.x;
    const y = event.touches[0]!.clientY - drag.at.y;
    if (!drag.way) {
      if (Math.hypot(x, y) < 6) return;
      drag.way = drag.from.scale > 1.01 ? "pan" : Math.abs(y) > Math.abs(x) ? "away" : "strip";
    }
    if (drag.way === "strip") return;
    event.preventDefault();
    if (drag.way === "pan") { set(keepIn({ ...drag.from, x: drag.from.x + x, y: drag.from.y + y }, size(), room())); return; }
    set({ scale: 1 - Math.min(Math.abs(y) / 1600, 0.2), x, y });
    veil(1 - Math.abs(y) / 480);
  }, { passive: false });
  const lift = (event: TouchEvent) => {
    if (pinch) { if (event.touches.length < 2) pinchEnd(); return; }
    const was = drag;
    drag = null;
    if (was?.way === "away") { if (Math.abs(pose.y) > 96) shut(); else settle(); return; }
    if (was?.way || !was || event.type === "touchcancel") return;
    const now = Date.now();
    if (now - lastTap < TAP_MS) { event.preventDefault(); lastTap = 0; toggle(centred(was.at.x, was.at.y)); } else lastTap = now;
  };
  on(strip, "touchend", lift, { passive: false });
  on(strip, "touchcancel", lift);

  // A mouse: a click looks closer and back, a drag moves the closer look.
  let held: { from: Pose; at: Point; moved: boolean } | null = null;
  on(strip, "pointerdown", (event) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    held = { from: pose, at: { x: event.clientX, y: event.clientY }, moved: false };
    strip.setPointerCapture?.(event.pointerId);
  });
  on(strip, "pointermove", (event) => {
    if (!held || held.from.scale <= 1.01) return;
    const x = event.clientX - held.at.x;
    const y = event.clientY - held.at.y;
    held.moved ||= Math.hypot(x, y) > 4;
    if (held.moved) set(keepIn({ ...held.from, x: held.from.x + x, y: held.from.y + y }, size(), room()));
  });
  on(strip, "pointerup", (event) => {
    if (!held) return;
    const { moved } = held;
    held = null;
    if (moved) return;
    const { left, right, top, bottom } = photo().getBoundingClientRect();
    // Beside the photo is out of it.
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) shut();
    else toggle(centred(event.clientX, event.clientY));
  });
  on(strip, "wheel", (event) => {
    if (!event.ctrlKey && pose.scale <= 1.01) return;
    event.preventDefault();
    const to = event.ctrlKey ? zoomAt(pose, between(pose.scale * Math.exp(-event.deltaY / 120), 1, CLOSEST), centred(event.clientX, event.clientY)) : { ...pose, x: pose.x - event.deltaX, y: pose.y - event.deltaY };
    set(to.scale <= 1.01 ? REST : keepIn(to, size(), room()));
  }, { passive: false });

  let frame = 0;
  on(strip, "scroll", () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      const index = between(Math.round(Math.abs(strip.scrollLeft) / (strip.clientWidth || 1)), 0, photos.length - 1);
      if (open && index !== current) show(index);
    });
  }, { passive: true });

  on(dialog, "cancel", (event) => { event.preventDefault(); shut(); });
  on(dialog, "keydown", (event) => {
    const way = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
    if (/^[+=]$/.test(event.key)) set(keepIn(zoomAt(pose, Math.min(CLOSEST, pose.scale * 1.5), { x: 0, y: 0 }), size(), room()), true);
    else if (event.key === "-") { const to = zoomAt(pose, pose.scale / 1.5, { x: 0, y: 0 }); set(to.scale <= 1.01 ? REST : keepIn(to, size(), room()), true); }
    else if (!way) return;
    else if (pose.scale > 1.01) set(keepIn({ ...pose, x: pose.x + way[0]! * 96, y: pose.y + way[1]! * 96 }, size(), room()), true);
    else if (way[0]) step(getComputedStyle(strip).direction === "rtl" ? (way[0] as 1 | -1) : (-way[0] as 1 | -1));
    else return;
    event.preventDefault();
  });
  window.addEventListener("popstate", () => {
    if (open) shut(true);
    history.scrollRestoration = "auto";
  }, { signal });
  signal.addEventListener("abort", () => { lie(null); root.style.removeProperty("overflow"); dialog.remove(); }, { once: true });

  return {
    open(source, fingers) {
      if (open || leaving) return;
      if (!dialog.isConnected) host.append(dialog);
      build();
      open = true;
      pose = REST;
      current = Math.max(0, sources.indexOf(source));
      // Back closes the view and leaves the page where it is.
      history.scrollRestoration = "manual";
      history.pushState({ ...(history.state as object | null), [HISTORY]: true }, "");
      dialog.showModal();
      root.style.overflow = "hidden";
      show(current);
      slide(current, false);
      dialog.toggleAttribute("data-one", photos.length < 2);
      if (!fingers) { veil(1); fly(true, () => undefined); return; }
      lifted = inPlace()?.pose ?? REST;
      set(lifted);
      veil(0);
      pinchFrom(fingers);
    },
    move: pinchTo,
    release: pinchEnd,
  };
}

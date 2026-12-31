import { createSwipe } from "@/lib/swipe";

/**
 * Zoom and move in the large photo: two fingers or a double tap, a mouse's
 * press (closer to the point pressed, which then follows it) and the keys
 * + and - with the arrows. A photo at its own size turns instead (`turn`: -1
 * to the one before, 1 to the next): a sideways swipe, or the left and right
 * keys. gallery-large.ts opens and closes the view and loads this
 * on its first opening.
 */
export function bindPhotoGestures(modal: HTMLElement, container: HTMLElement, image: HTMLImageElement, signal: AbortSignal, turn: (by: number) => void = () => undefined): { reset(): void } {
  const swipe = createSwipe();
  let swiping = false;
  let scale = 1;
  let pointX = 0;
  let pointY = 0;
  let startX = 0;
  let startY = 0;
  let dragging = false;
  let initialPinchDistance = 0;
  let initialScale = 1;
  let lastTap = 0;

  const transform = () => {
    container.toggleAttribute("data-closer", scale > 1);
    image.style.transform = `translate(${pointX}px, ${pointY}px) scale(${scale})`;
  };
  const reset = () => {
    scale = 1;
    pointX = 0;
    pointY = 0;
    transform();
  };

  modal.addEventListener(
    "keydown",
    (event) => {
      const zoom = /[+=]/.test(event.key) ? 1.5 : event.key === "-" ? 1 / 1.5 : 0;
      const arrow = scale > 1 ? ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].indexOf(event.key) : -1;
      if (scale === 1 && /^Arrow(?:Left|Right)$/.test(event.key)) turn(event.key === "ArrowLeft" ? -1 : 1);
      if (!zoom && arrow < 0) return;
      event.preventDefault();
      if (zoom) scale = Math.min(4, scale * zoom);
      else if (arrow % 2) pointY += arrow < 2 ? 80 : -80;
      else pointX += arrow < 2 ? 80 : -80;
      if (scale < 1.1) reset();
      else transform();
    },
    { signal },
  );

  container.addEventListener(
    "touchstart",
    (event) => {
      swiping = event.touches.length === 1 && scale === 1;
      if (swiping) swipe.start(event.touches[0]!.clientX);
      if (event.touches.length === 2) {
        event.preventDefault();
        initialPinchDistance = Math.hypot(
          event.touches[0]!.clientX - event.touches[1]!.clientX,
          event.touches[0]!.clientY - event.touches[1]!.clientY,
        );
        initialScale = scale;
      } else if (event.touches.length === 1 && scale > 1) {
        dragging = true;
        startX = event.touches[0]!.clientX - pointX;
        startY = event.touches[0]!.clientY - pointY;
      }
    },
    { passive: false, signal },
  );
  container.addEventListener(
    "touchmove",
    (event) => {
      if (swiping) swipe.move(event.touches[0]!.clientX);
      if (event.touches.length === 2 && initialPinchDistance > 0) {
        event.preventDefault();
        const distance = Math.hypot(
          event.touches[0]!.clientX - event.touches[1]!.clientX,
          event.touches[0]!.clientY - event.touches[1]!.clientY,
        );
        scale = Math.min(
          Math.max(1, initialScale * (distance / initialPinchDistance)),
          4,
        );
        transform();
      } else if (event.touches.length === 1 && dragging) {
        event.preventDefault();
        pointX = event.touches[0]!.clientX - startX;
        pointY = event.touches[0]!.clientY - startY;
        transform();
      }
    },
    { passive: false, signal },
  );
  container.addEventListener(
    "touchend",
    () => {
      dragging = false;
      const by = swiping ? swipe.turn() : 0;
      swiping = false;
      if (scale < 1.1) reset();
      if (by) turn(by);
    },
    { signal },
  );
  /** The point of the photo under the mouse stays under it, or comes with it: from one edge of the view to the other. */
  const follow = (event: MouseEvent) => {
    const view = container.getBoundingClientRect();
    const at = (point: number, start: number, size: number, photo: number) => Math.max(0, photo * scale - size) * (0.5 - (point - start) / size);
    // The photo as it stands, not its box: whole in the view, white room beside it.
    const fit = Math.min(view.width / (image.naturalWidth || 1), view.height / (image.naturalHeight || 1));
    pointX = at(event.clientX, view.left, view.width, image.naturalWidth * fit);
    pointY = at(event.clientY, view.top, view.height, image.naturalHeight * fit);
    transform();
  };
  container.addEventListener("pointermove", (event) => { if (event.pointerType === "mouse" && scale > 1) follow(event); }, { signal });
  container.addEventListener(
    "click",
    (event) => {
      if ((event as PointerEvent).pointerType === "mouse") {
        if (scale > 1) return reset();
        scale = 2.5;
        return follow(event);
      }
      const now = Date.now();
      if (now - lastTap < 300) {
        if (scale > 1) reset();
        else {
          scale = 2.5;
          transform();
        }
      }
      lastTap = now;
    },
    { signal },
  );
  return { reset };
}

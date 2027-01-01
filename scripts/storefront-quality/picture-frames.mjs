// A picture stands in the frame the store says it stands in: the editor draws that frame, tells the merchant its size and
// what is cut off, so a frame that differs would lie to him. The store's word comes from
// packages/shared/src/storefront-theme/pictures.ts (the gallery answers it for each page), the drawn one from the page.

/** A frame may differ from its word by this much of itself, and by a px of rounding. */
const APART = 0.02;

/** In the page: every marked frame, how its picture lies in it, and whether the words of a ready-made banner are all in sight. */
export function framesInPage() {
  return [...document.querySelectorAll("[data-picture]")].flatMap((frame) => {
    const section = frame.closest("[data-section-id]")?.dataset.sectionId;
    const image = frame.matches("img") ? frame : frame.querySelector("img");
    if (!section || !image) return [];
    const box = frame.getBoundingClientRect();
    const drawn = image.getBoundingClientRect();
    return [{
      section, path: frame.dataset.picture, width: box.width, height: box.height, objectFit: getComputedStyle(image).objectFit,
      shape: image.naturalWidth / image.naturalHeight, drawn: { width: drawn.width, height: drawn.height },
      box: { x: box.left + scrollX, y: box.top + scrollY, w: box.width, h: box.height },
    }];
  });
}

export function pictureFrameFindings(said, drawn) {
  const known = new Map(said.map((frame) => [`${frame.section} ${frame.path}`, frame]));
  const findings = drawn.flatMap((frame) => {
    const key = `${frame.section} ${frame.path}`;
    const word = known.get(key);
    known.delete(key);
    const at = `${frame.section} ${frame.path.replace(/\d+/, "n")}`;
    if (!word) return [{ rule: "picture-frame", at, what: key, message: "The store says nothing of this picture's frame.", box: frame.box }];
    const off = (a, b) => Math.abs(a - b) > Math.max(1, b * APART);
    // Long words make a banner higher, never lower.
    if (off(frame.width, word.width) || (off(frame.height, word.height) && !(word.grows && frame.height > word.height))) {
      return [{ rule: "picture-frame", at, what: key, message: `Drawn ${Math.round(frame.width)} x ${Math.round(frame.height)}, but the store says ${Math.round(word.width)} x ${Math.round(word.height)}.`, box: frame.box }];
    }
    // Whole: nothing of the file is cut, whether it is contained in the frame or the frame has its shape.
    const share = Math.min(frame.shape / (frame.drawn.width / frame.drawn.height), (frame.drawn.width / frame.drawn.height) / frame.shape);
    const whole = frame.objectFit === "contain" || share > 0.98;
    if (word.fit === "whole" && !whole) return [{ rule: "picture-frame", at, what: key, message: `It should show whole, and ${Math.round((1 - share) * 100)}% of it is cut off.`, box: frame.box }];
    if (word.fit === "fill" && frame.objectFit === "contain" && share < 0.98) return [{ rule: "picture-frame", at, what: key, message: "It should fill its frame, and does not.", box: frame.box }];
    return [];
  });
  return [...findings, ...[...known.keys()].map((key) => ({ rule: "picture-frame", at: "missing", what: key, message: `${key} is not drawn.`, box: null }))];
}

export async function pictureFindings(page, serverUrl, id) {
  const { width, height } = page.viewportSize();
  const said = await (await fetch(`${serverUrl}/__gallery/frames.json?id=${id}&width=${width}&height=${height}`)).json();
  return pictureFrameFindings(said, await page.evaluate(framesInPage));
}

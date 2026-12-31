// How a merchant's picture lies in its place, as the attributes of its frame
// and its image: the point that stays in view, whole or filled, and its own
// shape where the place takes it. The numbers of each place, and what a place
// does by itself: @scalius/shared/storefront-theme/pictures.ts.
import { mediaFocusOf, mediaGroundOf } from "@scalius/shared/media-variants";
import { STOREFRONT_OWN_PICTURE_MAX_PX, type StorefrontFocalPoint, type StorefrontPictureFit } from "@scalius/shared/storefront-theme";
import { coverSizes } from "@scalius/shared/responsive-sizes";

interface Photo { url: string; width?: number | null; height?: number | null }
interface Laid { fit?: StorefrontPictureFit; focalPoint?: StorefrontFocalPoint }

/** A photo's width over its height, short enough to write into a page; null while nobody knows its size. */
export const photoShape = ({ width, height }: Photo): number | null => (width && height ? Number((width / height).toFixed(4)) : null);

/** The part that stays in view: the point the merchant set in this place (the middle is no choice), else the photo's own. */
export function photoPoint({ url }: Photo, focalPoint: StorefrontFocalPoint | undefined): string | null {
  const point = focalPoint && (focalPoint.x !== 50 || focalPoint.y !== 50) ? focalPoint : mediaFocusOf(url);
  return point ? `${point.x}% ${point.y}%` : null;
}
const pointStyle = (photo: Photo, laid: Laid) => { const at = photoPoint(photo, laid.focalPoint); return at ? [`--photo-at:${at}`] : []; };
const styled = (rules: string[]) => (rules.length > 0 ? rules.join(";") : undefined);

/**
 * A picture that stands beside words by itself (a story, a look, the sign-up): shown whole, it stands in its own shape,
 * as wide as its place (`--place`, where that is not its column) or as high as it may be.
 */
export function alonePicture(photo: Photo, laid: Laid, sizes: string, frame: number | readonly number[]) {
  const shape = laid.fit === "whole" ? photoShape(photo) : null;
  return {
    style: styled([...pointStyle(photo, laid), ...(shape
      ? [`--wide:min(var(--place,100%),${Math.round(STOREFRONT_OWN_PICTURE_MAX_PX * shape)}px)`, "inline-size:var(--wide)", "margin-inline:calc((100% - var(--wide))/2)", `aspect-ratio:${shape}`]
      : [])]),
    sizes: shape ? sizes : coverSizes(sizes, frame, photo),
  };
}

/** The frame of a picture among others of one size (a tile, a card): shown whole, it lies on the photos' own ground there. */
export const frameOf = (photo: Photo, laid: Laid) => (laid.fit === "whole" ? { "data-whole": "", "data-ground": mediaGroundOf(photo.url) ?? undefined } : {});
export const framedPicture = (photo: Photo, laid: Laid, sizes: string, frame: number | readonly number[]) => ({
  style: laid.fit === "whole" ? undefined : styled(pointStyle(photo, laid)),
  sizes: laid.fit === "whole" ? sizes : coverSizes(sizes, frame, photo),
});

/** In the gallery only: which picture of its section a frame holds, for the check that measures every frame (`pnpm quality:storefront`). */
export const pictureMark = (path: string): { "data-picture"?: string } => (import.meta.env.DEV ? { "data-picture": path } : {});

import { mediaFocusOf, mediaGroundOf } from "@scalius/shared/media-variants";

/** What lies behind the thing on a photo, as its frame's attribute in markup written as text ("" while nobody measured it). */
export const groundAttribute = (url: string | null | undefined): string => {
  const ground = mediaGroundOf(url);
  return ground ? ` data-ground="${ground}"` : "";
};

/** The part of a photo that stays in view where a frame cuts it (`--photo-at`, which every such frame follows); undefined for the middle. */
export const photoAt = (url: string | null | undefined): string | undefined => {
  const focus = mediaFocusOf(url);
  return focus ? `--photo-at:${focus.x}% ${focus.y}%` : undefined;
};

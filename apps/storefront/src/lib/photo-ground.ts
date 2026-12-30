import { mediaGroundOf } from "@scalius/shared/media-variants";

/** What lies behind the thing on a photo, as its frame's attribute in markup written as text ("" while nobody measured it). */
export const groundAttribute = (url: string | null | undefined): string => {
  const ground = mediaGroundOf(url);
  return ground ? ` data-ground="${ground}"` : "";
};

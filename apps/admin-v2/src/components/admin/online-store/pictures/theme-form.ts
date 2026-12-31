/** Where a picture of the form stands in the theme being edited. */
import { useContext } from "react";
import { storefrontBannerRowOf, storefrontPicturePlace, type StorefrontPictureFacts, type StorefrontPicturePlace } from "@scalius/shared/storefront-theme";
import { mediaGroundOf } from "@scalius/shared/media-variants";
import type { MediaPreviews, SectionMediaPreview } from "../schema-form/media-previews";
import { FormSectionContext, ThemeFormContext } from "./form-context";

/** What is known of a picture chosen here. */
export const pictureFacts = (picture: SectionMediaPreview | undefined): StorefrontPictureFacts | null =>
  picture?.width && picture.height ? { width: picture.width, height: picture.height, ground: picture.ground ?? mediaGroundOf(picture.url) } : null;

/** Where the picture at a path of the section's settings (`slides.0.image`), or of its style (`style.image`), stands in this theme; null where the form knows no section. */
export function usePicturePlace(path: string, media: Pick<MediaPreviews, "previews">): StorefrontPicturePlace | null {
  const form = useContext(ThemeFormContext);
  const section = useContext(FormSectionContext);
  if (!form || !section || section.type === "app") return null;
  return storefrontPicturePlace(form.theme, section, path, {
    sizeOf: (id) => pictureFacts(media.previews.get(id)),
    row: section.type === "banner" ? storefrontBannerRowOf(form.sections, section.id) : undefined,
  });
}

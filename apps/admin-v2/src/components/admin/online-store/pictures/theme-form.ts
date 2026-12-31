/** The theme being edited, for the fields that stand deep in a form: a picture's frame follows the theme, and an icon the whole shop shows is set beside it. */
import { createContext, useContext } from "react";
import { storefrontBannerRowOf, storefrontPicturePlace, type StorefrontPictureFacts, type StorefrontPicturePlace, type StorefrontSection } from "@scalius/shared/storefront-theme";
import { mediaGroundOf } from "@scalius/shared/media-variants";
import type { SetTheme, Theme } from "../theme-fields";
import type { MediaPreviews, SectionMediaPreview } from "../schema-form/media-previews";

export interface ThemeForm {
  theme: Theme;
  setDraft: SetTheme;
  /** The sections of the page on show: banners in a row share its shape. */
  sections: readonly StorefrontSection[];
}
export const ThemeFormContext = createContext<ThemeForm | null>(null);
/** The section whose settings are on show. */
export const FormSectionContext = createContext<StorefrontSection | null>(null);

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

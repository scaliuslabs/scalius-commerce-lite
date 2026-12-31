/** The theme being edited, for the fields that stand deep in a form: a picture's frame follows the theme, and an icon the whole shop shows is set beside it. Apart from what works the frames out: the editor's first screen holds only this. */
import { createContext } from "react";
import type { StorefrontSection } from "@scalius/shared/storefront-theme";
import type { SetTheme, Theme } from "../theme-fields";

export interface ThemeForm {
  theme: Theme;
  setDraft: SetTheme;
  /** The sections of the page on show: banners in a row share its shape. */
  sections: readonly StorefrontSection[];
}
export const ThemeFormContext = createContext<ThemeForm | null>(null);
/** The section whose settings are on show. */
export const FormSectionContext = createContext<StorefrontSection | null>(null);

/**
 * "1 setting to fix": where a held-back part of the theme document is edited,
 * so the editor can open that tab and group, scroll to the field and focus
 * it. Section settings have their own path (their form ids); this is the
 * theme-wide parts (colours, brand, product cards, the announcement bar,
 * the units app skins draw and the one-product homepage).
 */
import { createContext, useContext } from "react";
import type { StorefrontThemeColorSet, StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { THEME_FIELD_IDS, colorFieldId, themeColorProblem } from "./theme-settings";

/** The groups of the Theme settings tab that hold fields which can be invalid. */
type ThemeSettingsGroup = "colors" | "logo" | "productCards";

export interface ThemeRevealRequest {
  group: ThemeSettingsGroup;
  /** The colour set whose field to show (the Colours group opens its tab). */
  colorSet?: StorefrontThemeColorSet;
  /** Changes on every click, so the same group opens again after it was closed. */
  nonce: number;
}

export type ProblemTarget =
  | { kind: "group"; group: ThemeSettingsGroup; fieldId: string | null; colorSet?: StorefrontThemeColorSet }
  | { kind: "part"; part: "announcement" | "header" | "footer" | "page"; fieldId: string | null }
  | { kind: "theme" };

/** The editor target of a held-back theme part (`tokens`, `brand`, `block:…`, `app:…`, `homeMode`). */
export function themeProblemTarget(theme: StorefrontThemeDocument, part: string): ProblemTarget {
  if (part === "tokens") {
    const problem = themeColorProblem(theme);
    return { kind: "group", group: "colors", fieldId: problem?.role ? colorFieldId(problem.role, problem.set) : null, colorSet: problem?.set ?? "colors" };
  }
  if (part === "brand") return { kind: "group", group: "logo", fieldId: THEME_FIELD_IDS.logo };
  if (part === "block:card" || part === "app:productCard") return { kind: "group", group: "productCards", fieldId: null };
  if (part === "app:header") return { kind: "part", part: "header", fieldId: null };
  if (part === "app:footer") return { kind: "part", part: "footer", fieldId: null };
  if (part === "block:topBar") return { kind: "part", part: "announcement", fieldId: null };
  if (part === "homeMode") return { kind: "part", part: "page", fieldId: THEME_FIELD_IDS.homeProduct };
  return { kind: "theme" };
}

/** The request the Theme settings panel reads (a group opens when it is named). */
export const ThemeRevealContext = createContext<ThemeRevealRequest | null>(null);
export const useThemeReveal = () => useContext(ThemeRevealContext);

/**
 * The colour set the editor's canvas shows: the one the Colours group edits
 * (the theme editor provides it; elsewhere the group keeps its own).
 */
export const PreviewColorSetContext = createContext<{
  set: StorefrontThemeColorSet;
  setSet: (set: StorefrontThemeColorSet) => void;
} | null>(null);

/**
 * Shows the preview on a phone or a computer: a group of settings that only
 * one of them shows opens on it, so a choice there is never without effect.
 */
export const ShowPreviewDeviceContext = createContext<((device: "phone" | "desktop") => void) | null>(null);

/** The part of the page on which a setting is seen. */
export type PreviewPart = "header" | "cards" | "details" | "footer";
/** Brings that part into the preview's view: a choice whose effect lies out of sight looks like one without any. */
export const ShowPreviewPartContext = createContext<((part: PreviewPart) => void) | null>(null);

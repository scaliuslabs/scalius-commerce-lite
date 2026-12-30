/** The themes a merchant can choose: the built-in ones in each start and those apps offer, and which one the draft still is. Only the Themes page asks. */
import {
  STOREFRONT_TEMPLATES,
  applyStorefrontAppTemplate,
  storefrontDarkColorsAreMade,
  storefrontTemplateTheme,
  storefrontThemeLook,
  storefrontThemeWithContent,
  type StorefrontAppTemplateTheme,
  type StorefrontStartId,
  type StorefrontTemplateId,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import type { ThemeApp } from "~/lib/api-query-options/online-store";
import { sameFormValue } from "~/lib/form-values";
import { darkColorsEdited, themeColorSets } from "./theme-settings";

function sameLook(left: StorefrontThemeDocument, right: StorefrontThemeDocument): boolean {
  return sameFormValue(left.tokens, right.tokens) && sameFormValue(left.blocks, right.blocks) && sameFormValue(left.pages, right.pages);
}

/** A template an app offers: its key (`<app id>/<template id>`), name, app and look. */
export interface AppTemplateEntry {
  key: string;
  name: string;
  description: string | null;
  /** What it is for, as the merchant would say it ("Furniture, home, light"); none: its name says it. */
  sells: readonly string[];
  /** Its home page as the app pictures it; null: none. */
  pictures: { computer: string; phone: string | null } | null;
  app: ThemeApp;
  theme: StorefrontAppTemplateTheme;
  /** Card fields the template names that this store cannot show: left out of `theme`. */
  omittedCardFields: readonly string[];
}

/**
 * The active apps' templates as the API lists them: it reads each one at this
 * store's document version and leaves out any that does not fit, so the list
 * is offered as it is (every switch is checked again on the server).
 */
export function appTemplates(apps: readonly ThemeApp[]): AppTemplateEntry[] {
  return apps.flatMap((app) => app.templates.map((template) => ({
    key: template.key,
    name: template.name,
    description: template.description,
    sells: template.sells,
    pictures: template.pictures,
    app,
    theme: template.theme as StorefrontAppTemplateTheme,
    omittedCardFields: template.omittedCardFields,
  })));
}

/** An app template applied to the document (`applyStorefrontAppTemplate`): its look, skins and homepage sections. */
export function applyAppTemplate(template: AppTemplateEntry, current: StorefrontThemeDocument): StorefrontThemeDocument {
  return applyStorefrontAppTemplate(current, template.key, template.theme);
}

/** The look of every theme in every start, as a new store begins with it; a theme's first start is the theme itself. */
const START_LOOKS = STOREFRONT_TEMPLATES.map(({ id, start }) => ({ id, start, look: storefrontThemeLook(storefrontTemplateTheme(id, start)) }));

/** The theme and start whose every choice the document still matches, if any (its content aside): the start it names first. */
export function selectedStart(theme: StorefrontThemeDocument): { id: StorefrontTemplateId; start: StorefrontStartId } | null {
  const look = storefrontThemeLook(theme);
  // A logo may have brought another header than the start's own (`storefrontThemeWithLogoSeen`): it is still that start.
  const matches = (each: StorefrontThemeDocument) => sameLook(each, theme.brand.logo === null ? look : { ...look, tokens: { ...look.tokens, headerTone: each.tokens.headerTone } });
  const found = [...START_LOOKS].sort((a, b) => Number(b.start === theme.start) - Number(a.start === theme.start)).find((each) => matches(each.look));
  return found ? { id: found.id, start: found.start } : null;
}

/** The look whose every choice the theme still matches, in any of its starts. */
export function selectedTemplate(theme: StorefrontThemeDocument): StorefrontTemplateId | null {
  return selectedStart(theme)?.id ?? null;
}

/**
 * A template's look (blocks, tokens, colours and homepage sections) with the
 * current document's content kept: logo, announcement and footer words, hero
 * slides, chosen categories and collections, and what `/` shows.
 */
export function applyTemplate(id: StorefrontTemplateId, current: StorefrontThemeDocument | null): StorefrontThemeDocument {
  return storefrontThemeWithContent(storefrontTemplateTheme(id), current);
}

/**
 * Applying a look replaced dark colours the merchant edited (they were
 * unreadable with it, so they were made again from its colours): the
 * merchant is told before choosing it.
 */
export function editedDarkColorsReplaced(current: StorefrontThemeDocument, applied: StorefrontThemeDocument): boolean {
  const dark = applied.tokens.darkColors;
  return darkColorsEdited(current) && themeColorSets(applied).includes("darkColors") && dark !== null
    && !sameFormValue(dark, current.tokens.darkColors) && storefrontDarkColorsAreMade(applied.tokens.colors, dark);
}

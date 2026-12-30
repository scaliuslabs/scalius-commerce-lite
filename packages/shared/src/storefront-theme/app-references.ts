// Where a theme document names an app (apps.ts, skins.ts), and which of
// those places a store does not show with a given set of active apps. The
// storefront draws an app's part only while the app is active and still
// declares it (apps/storefront/src/lib/extensions: `appSkin`,
// `appSlotComponents`, AppSection); otherwise core draws the unit and a
// section draws nothing. The document keeps the part and its words, publishing
// goes on, and the dashboard lists such parts (the live theme's and the
// draft's), and the live ones before an app is turned off.

import { wordsIn, type AppWords } from "../plugins/reader-text";
import { parsePluginSurfaceKey } from "../plugins/storefront";
import { storefrontComponentProductSlot, type StorefrontSkinTarget } from "../plugins/storefront-protocol";
import type { StorefrontThemeDocument } from "./document";
import { STOREFRONT_LAYOUT_SKIN_UNIT } from "./layout-shape";
import type { StorefrontPageTemplate } from "./pages";
import { storefrontThemeSectionLists } from "./section-lists";
import type { StorefrontSection } from "./sections";
import type { StorefrontThemeSkinUnit } from "./apps";

/**
 * What kind of app part: a component section (`type: "app"`), a core
 * section's own skin (`section.skin`), a unit skin (`apps.skins.<unit>`) or a
 * product-page app block (`blocks.product.apps[]`).
 */
export type StorefrontThemeAppPartKind = "section" | "section_skin" | "skin" | "product_block";

/** Where the part sits: a page's sections (by position), the product page, or the whole theme (a unit skin). */
export interface StorefrontThemeAppPlace {
  page: "home" | "landing" | "template" | "layout" | "theme";
  /** A landing page's handle. */
  slug?: string;
  /** A page template (`product` for a product app block). */
  template?: StorefrontPageTemplate;
  /** A named layout's id, with its kind as `template`. */
  layout?: string;
  /** The section's (or product block's) position, from 0. */
  index?: number;
}

export interface StorefrontThemeAppReference {
  pluginId: string;
  /** The app's section type, skin id or component type. */
  type: string;
  kind: StorefrontThemeAppPartKind;
  /** A skin's target: the unit, or `section:<core section type>`. */
  target?: StorefrontSkinTarget;
  /** The document path of the reference (`pages.home.2.settings.app`). */
  path: string;
  place: StorefrontThemeAppPlace;
  /** A hidden section: it draws nothing, so it never falls back. */
  hidden?: true;
}

const SKIN_UNITS: readonly StorefrontThemeSkinUnit[] = ["header", "footer", "product_card", "product_main", "listing_main"];

function sectionReferences(sections: readonly StorefrontSection[], base: string, place: Omit<StorefrontThemeAppPlace, "index">): StorefrontThemeAppReference[] {
  return sections.flatMap((section, index): StorefrontThemeAppReference[] => {
    const hidden = section.hidden === true ? { hidden: true as const } : {};
    if (section.type === "app") {
      const key = parsePluginSurfaceKey(section.settings.app);
      return key ? [{ ...key, kind: "section", path: `${base}.${index}.settings.app`, place: { ...place, index }, ...hidden }] : [];
    }
    const skin = section.skin ? parsePluginSurfaceKey(section.skin.app) : null;
    return skin ? [{
      ...skin,
      kind: "section_skin",
      target: `section:${section.type}`,
      path: `${base}.${index}.skin.app`,
      place: { ...place, index },
      ...hidden,
    }] : [];
  });
}

/** Every place the document names an app, in document order: unit skins, product blocks, then the pages. */
export function storefrontThemeAppReferences(theme: StorefrontThemeDocument): StorefrontThemeAppReference[] {
  const skins = theme.apps?.skins ?? {};
  const units = SKIN_UNITS.flatMap((unit): StorefrontThemeAppReference[] => {
    const ref = skins[unit];
    const key = ref ? parsePluginSurfaceKey(ref.app) : null;
    return key ? [{ ...key, kind: "skin", target: unit, path: `apps.skins.${unit}.app`, place: { page: "theme" } }] : [];
  });
  const productBlocks = (apps: StorefrontThemeDocument["blocks"]["product"]["apps"], path: string, place: Omit<StorefrontThemeAppPlace, "index">) =>
    (apps ?? []).flatMap((block, index): StorefrontThemeAppReference[] => {
      const key = parsePluginSurfaceKey(block.app);
      return key ? [{ ...key, kind: "product_block", path: `${path}.${index}.app`, place: { ...place, index } }] : [];
    });
  // A named layout's own design of its fixed part and its product blocks.
  const layouts = Object.entries(theme.layouts ?? {}).flatMap(([id, layout]): StorefrontThemeAppReference[] => {
    const place = { page: "layout" as const, template: layout.kind, layout: id };
    const skin = "skin" in layout && layout.skin ? parsePluginSurfaceKey(layout.skin.app) : null;
    const target = STOREFRONT_LAYOUT_SKIN_UNIT[layout.kind];
    return [
      ...(skin && target ? [{ ...skin, kind: "skin" as const, target, path: `layouts.${id}.skin.app`, place }] : []),
      ...(layout.kind === "product" ? productBlocks(layout.product.apps, `layouts.${id}.product.apps`, place) : []),
    ];
  });
  return [
    ...units,
    ...productBlocks(theme.blocks.product.apps, "blocks.product.apps", { page: "template", template: "product" }),
    ...layouts,
    ...storefrontThemeSectionLists(theme).flatMap(({ sections, path, place }) => sectionReferences(sections, path, place)),
  ];
}

/** What an active app offers a theme: the layout's `appExtensions`, or the theme editor's apps. */
export interface StorefrontThemeAppOffer {
  pluginId: string;
  sections: readonly string[];
  skins: ReadonlyArray<{ id: string; target: string }>;
  components: ReadonlyArray<{ type: string; targets: readonly string[] }>;
}

/** Whether the active app still declares the part, by the storefront's own rules. */
function declares(extension: StorefrontThemeAppOffer, reference: StorefrontThemeAppReference): boolean {
  switch (reference.kind) {
    case "section":
      return extension.sections.includes(reference.type);
    case "section_skin":
    case "skin":
      return extension.skins.some((skin) => skin.id === reference.type && skin.target === reference.target);
    case "product_block": {
      const component = extension.components.find((entry) => entry.type === reference.type);
      return component !== undefined && storefrontComponentProductSlot(component.targets) !== null;
    }
  }
}

/**
 * The parts the store does not show with these active apps: the app is not
 * active (or its storefront code is not approved), or it no longer declares
 * that section, that skin for that target, or that component for a product
 * slot. A hidden section shows nothing by the merchant's own choice.
 */
export function storefrontThemePartsNotShown(theme: StorefrontThemeDocument, apps: readonly StorefrontThemeAppOffer[]): StorefrontThemeAppReference[] {
  const byId = new Map(apps.map((app) => [app.pluginId, app]));
  return storefrontThemeAppReferences(theme).filter((reference) => {
    const app = byId.get(reference.pluginId);
    return !reference.hidden && !(app && declares(app, reference));
  });
}

// ── Named parts (deactivation warnings) ──────────────────

/** An installed app as its manifest names it and its storefront parts. */
export interface StorefrontThemeAppManifest {
  pluginId: string;
  manifest: {
    name: string;
    storefront: {
      sections: ReadonlyArray<{ type: string; name: AppWords }>;
      skins: ReadonlyArray<{ id: string; name: AppWords }>;
      components: ReadonlyArray<{ type: string; name: AppWords }>;
    };
  };
}

/** A part as the dashboard shows it: where it is and the app's own name for it. */
export interface StorefrontThemeAppPart {
  kind: StorefrontThemeAppPartKind;
  type: string;
  target?: StorefrontSkinTarget;
  path: string;
  place: StorefrontThemeAppPlace;
  /** The app's name for the section, skin or block; absent when it no longer declares one. */
  name?: string;
}

/** Most parts one answer lists (across apps); the rest are counted. */
export const STOREFRONT_THEME_APP_PARTS_MAX = 20;

function partName(app: StorefrontThemeAppManifest | undefined, reference: StorefrontThemeAppReference, reader: string | null): string | undefined {
  const storefront = app?.manifest.storefront;
  if (!storefront) return undefined;
  const name = reference.kind === "section" ? storefront.sections.find((entry) => entry.type === reference.type)?.name
    : reference.kind === "product_block" ? storefront.components.find((entry) => entry.type === reference.type)?.name
      : storefront.skins.find((entry) => entry.id === reference.type)?.name;
  return name === undefined ? undefined : wordsIn(name, reader);
}

/** A reference as a named part, its name in the staff member's language (`reader`; English without one). */
export function storefrontThemeAppPart(reference: StorefrontThemeAppReference, app?: StorefrontThemeAppManifest, reader: string | null = null): StorefrontThemeAppPart {
  const name = partName(app, reference, reader);
  return {
    kind: reference.kind,
    type: reference.type,
    ...(reference.target ? { target: reference.target } : {}),
    path: reference.path,
    place: reference.place,
    ...(name ? { name } : {}),
  };
}

/**
 * Parts named by their apps, bounded to `limit` in all: `parts` in document
 * order, `more` the parts left out.
 */
export function storefrontThemeAppParts(
  references: readonly StorefrontThemeAppReference[],
  apps: Iterable<StorefrontThemeAppManifest>,
  { limit = STOREFRONT_THEME_APP_PARTS_MAX, reader = null }: { limit?: number; reader?: string | null } = {},
): { parts: StorefrontThemeAppPart[]; more: number } {
  const byId = new Map([...apps].map((app) => [app.pluginId, app]));
  return {
    parts: references.slice(0, limit).map((reference) => storefrontThemeAppPart(reference, byId.get(reference.pluginId), reader)),
    more: Math.max(0, references.length - limit),
  };
}

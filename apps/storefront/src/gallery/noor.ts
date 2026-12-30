/** Real bundled Noor metadata and fixture data; all rendering stays in the production host. */
import { parsePluginManifest } from "@scalius/shared/plugins/manifest";
import { storefrontSettingsIn } from "@scalius/shared/plugins/settings-schema";
import { storefrontSettingNeeds, type StorefrontExtension, type StorefrontSkinTarget } from "@scalius/shared/plugins/storefront-components";
import { applyStorefrontAppTemplate, resolveStorefrontAppTemplateTheme, readStorefrontAppTemplateTheme, readStorefrontPagePresetSections, type StorefrontSection, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { BUNDLED_STOREFRONT_EXTENSIONS } from "../extensions/bundled.gen";
import { manifest } from "../../../../plugins/noor/src/index";
import type { HomepageAppSurface } from "../lib/app-surfaces";
import { cardProducts, mediaAsset, productDetail, type ProductScenario } from "./fixtures";

const parsed = parsePluginManifest(manifest);
if (!parsed.ok) throw new Error("The gallery needs a valid Noor manifest.");
const storefront = parsed.manifest.storefront;
const bundled = BUNDLED_STOREFRONT_EXTENSIONS[manifest.id];
if (!bundled) throw new Error("Pack Noor with pnpm plugin before opening its gallery cases.");

/** Noor's id, from its own manifest. */
export const NOOR_ID = manifest.id;

/** Same public layout shape as an active, approved bundled installation. */
export const NOOR_EXTENSION: StorefrontExtension = {
  pluginId: manifest.id,
  version: manifest.version,
  source: "bundled",
  release: bundled.release,
  sections: storefront.sections.map((section) => section.type),
  sectionSettings: Object.fromEntries(storefront.sections.map((section) => [section.type, storefrontSettingsIn(section.settings, [])])),
  skins: storefront.skins.map(({ id, target, settings, buyerPages }) => ({ id, target: target as StorefrontSkinTarget, settings: storefrontSettingsIn(settings, []), ...(buyerPages ? { buyerPages } : {}) })),
  components: storefront.components.map(({ type, targets, settings }) => ({ type, targets: [...targets], settings: storefrontSettingsIn(settings, []) })),
  islands: storefront.islands.map((island) => island.name),
  stylesheet: storefront.stylesheet,
  connect: storefront.connect,
};

/** Apply the actual plugin template through the same shared operation as the merchant builder. */
/** `language`: the shop's own, in which a theme's words arrive. */
export function noorTheme(base: StorefrontThemeDocument, language = "en"): StorefrontThemeDocument {
  // A shop's own language comes with its words; the gallery has none of the things a theme may name.
  const read = language === "en" ? null : resolveStorefrontAppTemplateTheme(storefront.templates[0]?.theme, storefront.templates[0]?.themeVersion ?? 0, () => null, NOOR_ID, "noor", { defaultLocale: language, locales: [language] });
  const template = read ? (read.ok ? read.value : null) : readStorefrontAppTemplateTheme(storefront.templates[0]?.theme, storefront.templates[0]?.themeVersion, NOOR_ID);
  if (!template) throw new Error("The Noor template no longer fits the theme document.");
  const theme = applyStorefrontAppTemplate(base, `${NOOR_ID}/noor`, template);
  theme.pages.home = theme.pages.home.map((section) => {
    if (section.type !== "app") return section;
    const values = { ...section.settings.values };
    if (section.settings.app === `${NOOR_ID}/hero`) values.image = "banner-eid";
    if (section.settings.app === `${NOOR_ID}/featured_product`) values.product = "prod_0";
    if (section.settings.app === `${NOOR_ID}/image_text`) values.image = "wide-story";
    if (section.settings.app === `${NOOR_ID}/collection_tiles`) values.tiles = [
      { image: "product-0", title: "Handwoven sarees", link: "/categories/women" },
      { image: "product-3", title: "Everyday essentials", link: "/collections/col-eid" },
    ];
    return { ...section, settings: { ...section.settings, values } };
  });
  return theme;
}

export function noorLandingSections(): StorefrontSection[] {
  const sections = readStorefrontPagePresetSections(storefront.pagePresets[0]?.sections, storefront.pagePresets[0]?.themeVersion);
  if (!sections) throw new Error("The Noor campaign preset no longer fits the section document.");
  return sections.map((section) => section.type === "app" && [`${NOOR_ID}/landing_hero`, `${NOOR_ID}/landing_order`].includes(section.settings.app)
    ? { ...section, settings: { ...section.settings, values: { ...section.settings.values, product: "prod_0" } } }
    : section);
}

/** API data only: the packed module and AppComponent render these through the real host. */
export function noorSectionSurfaces(sections: readonly StorefrontSection[], product: ProductScenario = "fashion"): HomepageAppSurface[] {
  return sections.flatMap((section) => {
    if (section.type !== "app" || !section.settings.app.startsWith(`${manifest.id}/`)) return [];
    const type = section.settings.app.slice(manifest.id.length + 1);
    const schema = NOOR_EXTENSION.sectionSettings[type];
    if (!schema) return [];
    const needs = storefrontSettingNeeds(schema, section.settings.values);
    return [{
      sectionId: section.id,
      component: {
        pluginId: manifest.id,
        type,
        values: section.settings.values,
        media: needs.mediaIds.map((id) => mediaAsset(id)),
        lists: needs.products.map(({ source, limit }) => ({
          source,
          products: source.startsWith("product:")
            ? [productDetail(product).product].filter((item) => source === `product:${item.id}`)
            : cardProducts(limit, 0, { bangla: product === "bangla" }),
        })),
      },
    }];
  });
}

/**
 * Any theme in any whole shop with any choices changed, for sheets that show
 * a setting's choices side by side: `try-<hex of a GalleryTry as JSON>`.
 */
import { STOREFRONT_TEMPLATES, storefrontTemplateTheme, type StorefrontStartId, type StorefrontTemplateId, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import type { GalleryEntry, GalleryPage, GalleryScenario } from "./entries";
import { noorTheme } from "./noor";
import { shopSlides, shopTagline, type GalleryShop } from "./shops";

export interface GalleryTry {
  look: StorefrontTemplateId | "noor";
  start?: StorefrontStartId;
  page: GalleryPage;
  shop: GalleryShop;
  /** One of the shop's goods, on its page. */
  handle?: string;
  /** Slides of the banner; by default as many as it shows at once. */
  slides?: number;
  /** What is changed in the document: "tokens.radius" -> "round". */
  set?: Record<string, unknown>;
  scenario?: GalleryScenario;
}

const made = new Map<string, GalleryEntry>();
export function tryEntry(id: string): GalleryEntry | null {
  if (!id.startsWith("try-")) return null;
  if (!made.has(id)) {
    const asked = JSON.parse(Buffer.from(id.slice(4), "hex").toString("utf8")) as GalleryTry;
    const noor = asked.look === "noor";
    const theme: StorefrontThemeDocument = noor ? noorTheme(storefrontTemplateTheme(STOREFRONT_TEMPLATES[0]!.id)) : storefrontTemplateTheme(asked.look as StorefrontTemplateId, asked.start);
    for (const section of theme.pages.home) if (section.type === "hero") section.settings.slides = shopSlides(asked.shop, asked.scenario?.locale === "bn", asked.slides ?? (section.settings.layout === "trio" ? 3 : 1));
    theme.blocks.footer = { ...theme.blocks.footer, settings: { ...theme.blocks.footer.settings, about: shopTagline(asked.shop) } } as typeof theme.blocks.footer;
    for (const [path, value] of Object.entries(asked.set ?? {})) {
      const keys = path.split(".");
      const last = keys.pop()!;
      const holder = keys.reduce<Record<string, unknown>>((at, key) => at[key] as Record<string, unknown>, theme as unknown as Record<string, unknown>);
      holder[last] = value;
    }
    made.set(id, {
      id, family: "tries", title: id, page: asked.page, theme, focus: { include: ["body"] },
      scenario: { menu: "compact", delivering: true, shop: asked.shop, ...(asked.handle ? { handle: asked.handle } : {}), ...(noor ? { noor: "active" as const } : {}), ...asked.scenario },
    });
  }
  return made.get(id)!;
}

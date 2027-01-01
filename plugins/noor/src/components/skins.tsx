// Noor's skins of two of the store's own sections. A skin draws a core section
// from the section's own data (its photo, products and words), so the merchant
// fills the store's section and the app only adds what the store's own drawing
// has not: points on a look's photo, and the numbers and reasons beside a
// story. Everything else about a page (header, cards, lists, footer) is the
// store's, in this template's colours and letters: an app that draws again what
// the store draws gives the merchant two of everything.
//
// A skin that draws nothing (an editorial layout it does not know) leaves the
// section to the store's own renderer.

import type { SectionSkinProps, StorefrontImage, StorefrontProductCard, StorefrontProductList } from "@scalius/plugin-sdk/storefront";
import { ShopTheLook } from "./sections/commerce";
import { RichText, Story, type Words } from "./sections/content";

/** The tone and spacing every Noor section shell takes. */
interface Shell {
  tone: string;
  spacing: string;
}

const none = (value: string | null | undefined): string | null => value ?? null;
const listOf = <Item,>(value: Item[] | null | undefined): Item[] => (Array.isArray(value) ? value : []);

/** A product list's cards, at most `limit`. */
const cardsOf = (list: StorefrontProductList | undefined, limit: number): StorefrontProductCard[] => listOf(list?.cards).slice(0, limit);

/** The words the merchant wrote around a section's heading, and the heading. */
const wordsOf = (heading: string | null | undefined, words: { eyebrow?: string; text?: string; cta?: { label: string; href: string } | null }): Words => ({
  eyebrow: none(words.eyebrow), heading: none(heading), text: none(words.text), label: words.cta?.label ?? null, link: words.cta?.href ?? null,
});

/** The section's picture as the merchant laid it: filled or whole, and the point he keeps in view. */
const laid = (image: StorefrontImage | null | undefined, { fit, focalPoint }: Pick<StorefrontImage, "fit" | "focalPoint">): StorefrontImage | null =>
  (image ? { ...image, ...(fit ? { fit } : {}), ...(focalPoint ? { focalPoint } : {}) } : null);

interface LookSkinSettings extends Shell {
  hotspots: Array<{ x: number | null; y: number | null; title: string | null; text: string | null; link: string | null }>;
  image_side: string;
}

/** A lookbook's photo with Noor's numbered points, beside its products. */
export function LookSkin({ settings, data, context, instanceId }: SectionSkinProps<"lookbook", LookSkinSettings>) {
  const { title, image, products: source, ...words } = data.settings;
  return (
    <ShopTheLook objects={{}} instanceId={instanceId} context={context} settings={{
      ...wordsOf(title, words), ...settings, image: laid(image, data.settings), hotspots: listOf(settings.hotspots), products: cardsOf(source, 4),
    }} />
  );
}

interface StorySkinSettings extends Shell {
  points: Array<{ text: string | null }>;
  stats: Array<{ value: string | null; label: string | null }>;
  align: string;
  size: string;
}

/** An editorial section's rich text or image-with-text layout; other layouts stay the store's. */
export function StorySkin({ settings, data, context, instanceId }: SectionSkinProps<"editorial", StorySkinSettings>) {
  const section = data.settings;
  if (section.layout === "rich-text") {
    return <RichText objects={{}} instanceId={instanceId} context={context} settings={{ ...wordsOf(section.heading, section), ...settings, text: section.body }} />;
  }
  if (section.layout === "image-with-text") {
    return (
      <Story objects={{}} instanceId={instanceId} context={context} settings={{
        ...wordsOf(section.heading, section), ...settings, text: section.body, image: laid(section.image, section), image_side: section.imageSide,
        points: listOf(settings.points), stats: listOf(settings.stats),
      }} />
    );
  }
  return null;
}

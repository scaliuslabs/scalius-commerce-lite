// Noor's skins of the store's own sections. A skin draws a core section from
// the section's own data (its slides, products, categories, questions and the
// words around its heading), so the merchant fills the store's section and
// Noor only gives it its look; a skin has a setting only for what the store
// has no field for (a layout, a ground, a point on a photo). Each adapter maps
// that data onto the markup components in ./sections.
//
// A skin that draws nothing (an editorial layout it does not know) leaves the
// section to the store's own renderer.

import { t, type SectionSkinProps, type StorefrontImage, type StorefrontProductCard, type StorefrontProductList, type StorefrontRenderContext } from "@scalius/plugin-sdk/storefront";
import { Section, SectionHead, text } from "./ui";
import { NamedOpening, Openings } from "./sections/hero";
import { CollectionTiles, ProductShowcase, PromoCountdown, PromoTiles, ShopTheLook } from "./sections/commerce";
import { Faq, Promises, RichText, SignupCall, Story, type Words } from "./sections/content";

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

/** The same over a list of products: its link leads to the list's own page unless the merchant wants another, or none. */
function listWords(heading: string | null | undefined, words: Parameters<typeof wordsOf>[1], list: StorefrontProductList | undefined, context: StorefrontRenderContext): Words {
  return words.cta !== undefined || !list?.url ? wordsOf(heading, words)
    : { ...wordsOf(heading, words), label: t(context, { en: "See all", bn: "সব দেখুন" }), link: list.url };
}

// ── The opening ──────────────────────────────────────────────────────────

interface HeroSkinSettings {
  layout: string;
  position: string;
  height: string;
  tone: string;
  second_label: string | null;
  second_link: string | null;
  autoplay: boolean;
  interval: number;
  heading: string | null;
  text: string | null;
  label: string | null;
  link: string | null;
}

/** The slides, one or several; without a photo the shop's name beside its newest products. */
export function HeroSkin({ settings, data, context, instanceId }: SectionSkinProps<"hero", HeroSkinSettings>) {
  const photo = (image: StorefrontImage | null | undefined, alt: string): StorefrontImage | null => (image ? { ...image, alt: alt || image.alt } : null);
  const slides = listOf(data.settings.slides).filter((slide) => slide.image || slide.phoneImage);
  const eager = data.aboveFold === true;
  if (slides.length === 0) return <NamedOpening settings={{ ...settings, products: listOf(data.cards) }} context={context} eager={eager} />;
  return (
    <Openings instanceId={instanceId} context={context} eager={eager} settings={{
      layout: settings.layout, height: settings.height, tone: settings.tone, autoplay: settings.autoplay, interval: settings.interval,
      slides: slides.map((slide, index) => ({
        image: photo(slide.image, slide.alt),
        phone_image: photo(slide.phoneImage, slide.alt),
        focus: slide.focalPoint,
        phone_focus: slide.phoneFocalPoint,
        eyebrow: none(slide.eyebrow),
        heading: none(slide.heading),
        text: none(slide.text),
        label: none(slide.buttonLabel),
        link: slide.link,
        ...(index === 0 && text(slide.heading) ? { second_label: settings.second_label, second_link: settings.second_link } : {}),
        product: slide.product ?? null,
        position: settings.position,
      })),
    }} />
  );
}

// ── Products ─────────────────────────────────────────────────────────────

interface ProductsSkinSettings extends Shell {
  layout: string;
  columns: number;
}

/** Tabs: each core tab is a tab here, its products the tab's list. */
export function ProductTabsSkin({ settings, data, context, instanceId }: SectionSkinProps<"product_tabs", ProductsSkinSettings>) {
  const { title, limit = 8, ...words } = data.settings;
  const tabs = listOf(data.settings.tabs);
  return (
    <ProductShowcase objects={{}} instanceId={instanceId} context={context} settings={{
      ...listWords(title, words, tabs[0]?.products, context), ...settings, eager: data.aboveFold === true,
      tabs: tabs.map((tab) => ({ label: tab.label, products: cardsOf(tab.products, limit) })),
    }} />
  );
}

/** A grid: the core grid's columns and rows. */
export function ProductGridSkin({ settings, data, context, instanceId }: SectionSkinProps<"product_grid", Shell>) {
  const { title, products: source, columns = 4, rows = 2, ...words } = data.settings;
  return (
    <ProductShowcase objects={{}} instanceId={instanceId} context={context} settings={{
      ...listWords(title, words, source, context), ...settings, layout: "grid", columns, eager: data.aboveFold === true,
      tabs: [{ label: null, products: cardsOf(source, columns * rows) }],
    }} />
  );
}

/** A scrolling row. */
export function ProductRailSkin({ settings, data, context, instanceId }: SectionSkinProps<"product_rail", ProductsSkinSettings>) {
  const { title, products: source, limit = 12, ...words } = data.settings;
  return (
    <ProductShowcase objects={{}} instanceId={instanceId} context={context} settings={{
      ...listWords(title, words, source, context), ...settings, layout: "row", eager: data.aboveFold === true,
      tabs: [{ label: null, products: cardsOf(source, limit) }],
    }} />
  );
}

// ── Tiles ────────────────────────────────────────────────────────────────

interface TilesSkinSettings extends Shell {
  layout: string;
}

/** The merchant's categories, or the shop's own top ones while none is picked. */
export function CategoryTilesSkin({ settings, data, context, instanceId }: SectionSkinProps<"category_tiles", TilesSkinSettings>) {
  return (
    <CollectionTiles objects={{}} instanceId={instanceId} context={context} settings={{
      ...wordsOf(data.settings.title, data.settings), ...settings,
      tiles: listOf(data.settings.categories).map((tile) => ({ image: tile.image, title: tile.title, subtitle: null, link: tile.url })),
    }} />
  );
}

/** "Shop by" cards (a photo, a label and a link each) as photo tiles, or as cards to read: a journal. */
export function ShopByTilesSkin({ settings, data, context, instanceId }: SectionSkinProps<"shop_by", TilesSkinSettings>) {
  return (
    <CollectionTiles objects={{}} instanceId={instanceId} context={context} settings={{
      ...wordsOf(data.settings.title, data.settings), ...settings,
      tiles: listOf(data.settings.cards).map((card) => ({ image: card.image, title: card.title, subtitle: none(card.subtitle), link: card.href })),
    }} />
  );
}

/** The banner mosaic's photos as large links; a tile's alt text is its title. */
export function PromoTilesSkin({ settings, data, context, instanceId }: SectionSkinProps<"banner_mosaic", Shell & { height: string }>) {
  return (
    <PromoTiles objects={{}} instanceId={instanceId} context={context} settings={{
      ...wordsOf(data.settings.heading, data.settings), ...settings,
      items: listOf(data.settings.tiles).map((tile) => ({ image: tile.image, title: tile.alt, link: tile.href })),
    }} />
  );
}

// ── Shop the look, a running offer ───────────────────────────────────────

interface LookSkinSettings extends Shell {
  hotspots: Array<{ x: number | null; y: number | null; title: string | null; text: string | null; link: string | null }>;
  image_side: string;
}

/** A lookbook's photo with Noor's numbered points, beside its products. */
export function LookSkin({ settings, data, context, instanceId }: SectionSkinProps<"lookbook", LookSkinSettings>) {
  const { title, image, products: source, ...words } = data.settings;
  return (
    <ShopTheLook objects={{}} instanceId={instanceId} context={context} settings={{
      ...wordsOf(title, words), ...settings, image, hotspots: listOf(settings.hotspots), products: cardsOf(source, 4),
    }} />
  );
}

/** A deal block: its words and photo with the time to its promotion's end, then its products. */
export function SaleSkin({ settings, data, context, instanceId }: SectionSkinProps<"deal_block", Shell>) {
  const { title, products: source, promotion, image, ...words } = data.settings;
  const end = promotion ? Date.parse(promotion.endsAt) : Number.NaN;
  const shown = { ...listWords(title, words, source, context) };
  const banner = Number.isFinite(end) || image;
  const products = listOf(source?.cards);
  return (
    <>
      {banner ? <PromoCountdown objects={{}} instanceId={instanceId} context={context} settings={{ ...shown, ...settings, image: image ?? null, end: Number.isFinite(end) ? end : null }} /> : null}
      <ProductShowcase objects={{}} instanceId={`${instanceId}-products`} context={context} settings={{
        ...(banner ? { eyebrow: null, heading: null, text: null, label: null, link: null } : shown),
        tabs: [{ label: null, products }], layout: "row", columns: 4, tone: banner ? "plain" : settings.tone, spacing: settings.spacing, eager: !banner && data.aboveFold === true,
      }} />
    </>
  );
}

// ── Benefits, story, text ────────────────────────────────────────────────

/** The store's delivery facts or the merchant's own points. */
export function PromisesSkin({ settings, data, context, instanceId }: SectionSkinProps<"usp_strip", Shell>) {
  return (
    <Promises objects={{}} instanceId={instanceId} context={context} settings={{
      ...wordsOf(data.settings.heading, data.settings), ...settings,
      items: listOf(data.settings.source?.items).map((item) => ({ title: item.title, text: none(item.detail) })),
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
        ...wordsOf(section.heading, section), ...settings, text: section.body, image: section.image, image_side: section.imageSide,
        points: listOf(settings.points), stats: listOf(settings.stats),
      }} />
    );
  }
  return null;
}

/** Long text below the page as Noor's text block. */
export function TextSkin({ settings, data, context, instanceId }: SectionSkinProps<"seo_text", Pick<StorySkinSettings, "align" | "size" | "tone" | "spacing">>) {
  return <RichText objects={{}} instanceId={instanceId} context={context} settings={{ ...wordsOf(data.settings.heading, data.settings), ...settings, text: data.settings.body }} />;
}

// ── Questions, newsletter, specifications ────────────────────────────────

/** The store's questions as Noor's accordion, with FAQ markup unless turned off. */
export function FaqSkin({ settings, data, context, instanceId }: SectionSkinProps<"faq", Shell & { structured_data: boolean }>) {
  return <Faq objects={{}} instanceId={instanceId} context={context} settings={{ ...wordsOf(data.settings.heading, data.settings), ...settings, questions: listOf(data.settings.items) }} />;
}

/** The newsletter section as one line and a button to the store's sign-up page. */
export function SignupSkin({ settings, data, context, instanceId }: SectionSkinProps<"newsletter", Shell>) {
  const { heading, text: words, eyebrow, image, buttonLabel } = data.settings;
  return (
    <SignupCall objects={{}} instanceId={instanceId} context={context} settings={{
      ...settings, image: image ?? null, eyebrow: none(eyebrow), heading: none(heading), text: none(words), button: none(buttonLabel),
    }} />
  );
}

/** Specifications use the same resolved custom-field values as the core section. */
export function SpecificationsSkin({ settings, data, context }: SectionSkinProps<"specifications", Shell>) {
  const rows = listOf(data.settings.rows).filter((row) => text(row.label) && text(row.value));
  const fields = data.settings.objectFields ?? [];
  if (!rows.length && !fields.length) return null;
  return <Section name="specifications" tone={settings.tone} space={settings.spacing}>
    <SectionHead eyebrow={text(data.settings.eyebrow)} heading={text(data.settings.heading)} body={text(data.settings.text)} context={context} />
    <dl class="noor-specifications">{fields.length ? fields.map((field) => <div>
      <dt>{field.name}</dt>
      <dd>{field.parts.map((part, index) => <span>
        {index > 0 ? ", " : null}
        {part.kind === "text" ? part.text : null}
        {part.kind === "link" ? <a href={part.href} target={part.external ? "_blank" : undefined} rel={part.external ? "noopener noreferrer" : undefined}>{part.label}</a> : null}
        {part.kind === "color" ? part.value : null}
        {part.kind === "image" ? <img src={part.asset.url} alt={part.asset.alt || data.settings.heading} width={part.asset.width ?? 480} height={part.asset.height ?? 480} loading="lazy" /> : null}
      </span>)}</dd>
    </div>) : rows.map((row) => <div><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>
  </Section>;
}

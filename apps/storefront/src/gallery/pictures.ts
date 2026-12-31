/**
 * Every place a merchant can put a picture or an icon, with every kind of
 * picture merchants really have, in every look the store offers: every pair of
 * them on one page (covering.ts). The check measures each drawn frame against
 * what the store says of its place (@scalius/shared/storefront-theme/pictures.ts),
 * so the size and the preview the editor shows cannot come to differ from the shop.
 */
import {
  STOREFRONT_CART_SIGNS, STOREFRONT_HERO_LAYOUTS, STOREFRONT_ICON_LINE_IDS, STOREFRONT_TEMPLATES, storefrontPicturePlace, storefrontTemplateTheme, storefrontVisibleSection,
  type StorefrontIconValue, type StorefrontPictureSize, type StorefrontSection, type StorefrontSectionOf, type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { mediaGroundOf } from "@scalius/shared/media-variants";
import { coveringArray, type CombinationRow, type CombinationSet, type Factor } from "./covering";
import { baseTheme, contentSection, WHOLE_PAGE, type GalleryEntry } from "./entries";
import { BANGLA_LONG, imageUrl, mediaShape } from "./fixtures";
import { noorTheme } from "./noor";

/** The pictures merchants have: banners drawn for a computer, a feed or a phone, with words to their very edge; a stamp; a logo without a ground; a head at the top; a thing on white. */
export const PICTURES = ["drawnwide-1", "drawnsquare-1", "drawnphone-1", "drawntiny-1", "clear-logo", "portrait-1", "white-thing", "wide-room"] as const;
/** Where a picture stands: a section, and how many things stand in it. */
const PLACES = [
  ...STOREFRONT_HERO_LAYOUTS.flatMap((layout) => [`hero-${layout}`, `hero-${layout}-tall`]), "banner-full", "banner-two-up", "banner-three", "banner-four-up",
  "mosaic-1", "mosaic-2", "mosaic-3", "mosaic-4", "mosaic-5", "shop_by-2", "shop_by-3", "shop_by-5", "lookbook-tall", "lookbook-square", "story-start", "story-end", "newsletter", "video",
] as const;
const LOOKS = [...STOREFRONT_TEMPLATES.map(({ start }) => start), "noor"];
const WIDTHS = [360, 390, 768, 1024, 1280, 1440];
interface Place { place: string; width: number }

const factors: Array<Factor<Place>> = [
  { name: "page", levels: ["home"], shows: () => true },
  { name: "state", levels: ["top"], shows: () => true },
  { name: "place", levels: [...PLACES], shows: () => true },
  { name: "width", levels: WIDTHS.map(String), shows: () => true },
  { name: "look", levels: LOOKS, shows: () => true },
  { name: "picture", levels: [...PICTURES], shows: () => true },
  { name: "fit", levels: ["own-way", "fill", "whole"], shows: () => true },
  { name: "point", levels: ["middle", "corner"], shows: () => true },
  { name: "words", levels: ["none", "said"], shows: ({ place }) => /^(hero|banner)/.test(place) },
  { name: "more", levels: ["one", "three", "mixed"], shows: ({ place }) => place.startsWith("hero") },
  { name: "phonePicture", levels: ["none", "drawnphone-1", "drawnsquare-1"], shows: ({ place }) => place.startsWith("hero") },
  { name: "icons", levels: ["own-way", "chosen", "pictures", "none"], shows: () => true },
  { name: "cartSign", levels: [...STOREFRONT_CART_SIGNS], shows: () => true },
  { name: "iconLine", levels: [...STOREFRONT_ICON_LINE_IDS], shows: () => true },
  { name: "bar", levels: ["menu", "tabs"], shows: ({ width }) => width < 1024 },
  { name: "scheme", levels: ["light", "dark"], shows: () => true },
  { name: "locale", levels: ["en", "bn"], shows: () => true },
];
/** What the owner's shops met first. */
const FIRST: CombinationRow[] = [
  { place: "hero-cover", width: "1440", look: "bazaar", picture: "drawnwide-1", fit: "own-way", words: "none", more: "one", phonePicture: "none" },
  { place: "hero-cover", width: "390", look: "studio", picture: "drawnwide-1", fit: "own-way", words: "none", more: "one", phonePicture: "none" },
  { place: "hero-inset-tall", width: "1440", look: "nest", picture: "drawnsquare-1", fit: "own-way", words: "none", more: "one", phonePicture: "drawnphone-1" },
  { place: "hero-cover-tall", width: "390", look: "studio", picture: "drawnwide-1", fit: "own-way", words: "none", more: "three", phonePicture: "drawnphone-1" },
];
const at: Place[] = PLACES.flatMap((place) => WIDTHS.map((width) => ({ place, width })));
export const pictureCombinations = (seed: number): CombinationSet => coveringArray({ factors, places: at, first: FIRST, seed });

const ICONS: Record<string, readonly [StorefrontIconValue, StorefrontIconValue, StorefrontIconValue] | null> = {
  "own-way": null,
  chosen: [{ source: "store", name: "motorbike" }, { source: "store", name: "leaf" }, { source: "store", name: "headset" }],
  pictures: [{ source: "image", image: "clear-logo" }, { source: "image", image: "drawnsquare-1" }, { source: "image", image: "white-thing" }],
  none: [{ source: "none" }, { source: "none" }, { source: "none" }],
};

function pictureSection(row: CombinationRow): StorefrontSection[] {
  const picture = row.picture!;
  const other = PICTURES[(PICTURES.indexOf(picture as (typeof PICTURES)[number]) + 3) % PICTURES.length]!;
  const laid = { ...(row.fit === "own-way" ? {} : { fit: row.fit }), focalPoint: row.point === "corner" ? { x: 20, y: 8 } : { x: 50, y: 50 } };
  const words = row.words === "said";
  const heading = row.locale === "bn" ? BANGLA_LONG.slice(0, 40) : "The Eid edit is here";
  const [type = "", ...rest] = row.place!.split("-");
  const how = rest.join("-");
  const many = <Item>(count: number, one: (id: string, index: number) => Item) => Array.from({ length: count }, (_, index) => one(index % 2 ? other : picture, index));
  switch (type) {
    case "hero": {
      // A ready-made banner first, then slides with words, on a photo and beside a thing on white.
      const mixed = (image: string, index: number) => (index === 0 ? { ...slide(image), heading: undefined, text: undefined, buttonLabel: undefined } : { ...slide(index === 1 ? "white-thing" : "wide-room"), heading, text: "Handwoven, delivered in two days", buttonLabel: "Shop now" });
      const slide = (image: string) => ({
        image, ...laid, alt: "", link: "/search", ...(row.phonePicture && row.phonePicture !== "none" ? { phoneImage: row.phonePicture } : {}),
        ...(words ? { heading, text: "Handwoven, delivered in two days", buttonLabel: "Shop now" } : {}),
      });
      return [contentSection("hero", "pictured", { layout: rest[0], tall: rest[1] === "tall", slides: many(row.more === "one" ? 1 : 3, row.more === "mixed" ? mixed : slide) })];
    }
    case "banner":
      return many({ full: 1, "two-up": 2, three: 3, "four-up": 4 }[how]!, (image, index) =>
        contentSection("banner", index ? `pictured-${index}` : "pictured", { layout: how === "three" ? "four-up" : how, mediaId: image, ...laid, ...(words ? { heading, text: "", cta: { label: "Shop now", href: "/search" } } : { heading: "", text: "", cta: null, link: "/search" }) }));
    case "mosaic":
      return [contentSection("banner_mosaic", "pictured", { tiles: many(Number(how), (mediaId) => ({ mediaId, alt: "", href: "/search", ...laid })) })];
    case "shop_by":
      return [contentSection("shop_by", "pictured", { cards: many(Number(how), (mediaId) => ({ mediaId, title: heading, href: "/search", ...laid })) })];
    case "lookbook":
      return [contentSection("lookbook", "pictured", { photo: how, mediaId: picture, ...laid })];
    case "story":
      return [{ ...contentSection("editorial", "pictured"), settings: { layout: "image-with-text", heading, body: "Our weavers work on wooden looms in Tangail.", mediaId: picture, imageSide: how, ...laid } } as StorefrontSection];
    case "newsletter":
      return [contentSection("newsletter", "pictured", { mediaId: picture, ...laid })];
    default:
      return [contentSection("video", "pictured", { mediaId: picture, ...laid })];
  }
}

function pictureTheme(row: CombinationRow): StorefrontThemeDocument {
  const look = STOREFRONT_TEMPLATES.find(({ start }) => start === row.look);
  const theme = look ? storefrontTemplateTheme(look.id, look.start) : noorTheme(baseTheme());
  const icons = ICONS[row.icons!] ?? [];
  const [first, second, third] = icons;
  const icon = (value: StorefrontIconValue | undefined) => (value ? { icon: value } : {});
  theme.tokens = { ...theme.tokens, colorScheme: row.scheme as "light" | "dark", cartSign: row.cartSign as "bag", iconLine: row.iconLine as "fine" };
  theme.blocks.topBar = { variant: "announcement", settings: { text: row.locale === "bn" ? "সারা দেশে ক্যাশ অন ডেলিভারি" : "Free delivery inside Dhaka", link: null, ...icon(first) } };
  if (first && second && third) theme.blocks.facts = { delivery: first, cod: second, returns: third };
  if (row.bar === "tabs") {
    const tab = first && first.source !== "none" ? first : ({ source: "store", name: "gift" } as const);
    theme.blocks.mobileNav = { variant: "bottom-tabs", settings: { tabs: [{ kind: "home" }, { kind: "categories" }, { kind: "link", label: "Gifts", icon: tab, href: "/pages/gifts" }, { kind: "cart" }] } };
  }
  theme.pages.home = [
    ...pictureSection(row),
    contentSection("usp_strip", "points", { style: "icons", source: { kind: "custom", items: [{ title: "Free delivery", detail: "Inside Dhaka", ...icon(first) }, { title: "Pure cotton", detail: "", ...icon(second) }, { title: "Call us any time", detail: "9 to 9", ...icon(third) }] } }),
    contentSection("utility_cards", "helpers", { cards: [{ title: "Track your order", text: "See where it is", href: "/track-order", ...icon(second) }, { title: "Our shops", text: "", href: "/search", ...icon(third) }] }),
    { ...contentSection("editorial", "columns"), settings: { layout: "multicolumn", heading: "Why us", columns: [{ title: "Made here", text: "Every piece is woven in Bangladesh.", ...icon(first) }, { title: "Made to last", text: "Wash it a hundred times.", ...icon(second) }] } } as StorefrontSection,
    contentSection("usp_strip", "facts", { style: "icons", source: { kind: "delivery-facts" } }),
  ];
  return theme;
}

const made = new Map<string, GalleryEntry>();
/** `pictures-<seed>-<row>`. */
export function pictureEntry(seed: number, index: number): GalleryEntry | null {
  const id = `pictures-${seed}-${index}`;
  const row = made.has(id) ? null : pictureCombinations(seed).rows[index];
  if (row) {
    made.set(id, {
      id, family: "pictures", title: Object.entries(row).map(([name, level]) => `${name}=${level}`).join(", "), page: "home", theme: pictureTheme(row), focus: WHOLE_PAGE,
      scenario: { menu: "compact", delivering: true, ...(row.locale === "bn" ? { locale: "bn" as const } : {}), ...(row.look === "noor" ? { noor: "active" as const } : {}) },
    });
  }
  return made.get(id) ?? null;
}

/** What the store says of every picture of an entry's sections at a size of the screen: its frame, and whether it is filled. */
export function pictureFrames(entry: GalleryEntry, view: StorefrontPictureSize): Array<{ section: string; path: string; fit: string; grows: boolean; width: number; height: number }> {
  const screen = view.width < 768 ? "phone" : "computer";
  const sizeOf = (id: string) => ({ ...mediaShape(id), ground: mediaGroundOf(imageUrl(id)) });
  const shown = entry.theme.pages.home.map((section) => storefrontVisibleSection(section));
  const banners = shown.filter((section): section is StorefrontSectionOf<"banner"> => section.type === "banner");
  return shown.flatMap((section) => {
    const settings = section.settings as Record<string, unknown>;
    // The words of one slide may make the whole row higher.
    const worded = section.type === "hero" && section.settings.slides.some((slide) => slide.heading || slide.text || slide.eyebrow);
    const lists = (["slides", "tiles", "cards"] as const).flatMap((list) => (Array.isArray(settings[list]) ? (settings[list] as unknown[]).map((_, index) => `${list}.${index}.${list === "slides" ? "image" : "mediaId"}`) : []));
    return [...lists, ...(settings.mediaId ? ["mediaId"] : [])].flatMap((path) => {
      const place = storefrontPicturePlace(entry.theme, section, path, { sizeOf, row: section.type === "banner" ? banners : undefined });
      const frame = place?.frame(view);
      // A thing on white stands in the room its words leave: nothing of it is cut, whatever that is.
      return place && frame && place.kind !== "thing" ? [{ section: section.id, path, fit: place.fit(screen), grows: worded || place.kind === "words", ...frame }] : [];
    });
  });
}

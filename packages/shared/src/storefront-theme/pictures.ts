// How large each picture a merchant places is drawn, how it lies there, and
// what therefore suits it: the numbers behind the editor's picture field (its
// frames are the shop's, its size is this place's) and behind the storefront's
// own choice between filling a frame and showing a picture whole. The
// components draw with their own CSS; `pnpm quality:storefront` measures every
// drawn frame against this file, so the two cannot drift apart.
import type { MediaGround } from "../media-variants";
import type { StorefrontThemeDocument } from "./document";
import { storefrontCanonicalJson } from "./fingerprint";
import type { StorefrontPictureFit } from "./picture-settings";
import type { StorefrontPictureSize } from "./record-pictures";
import type { StorefrontHeroSlide, StorefrontSection, StorefrontSectionOf } from "./sections";
import { STOREFRONT_PAGE_WIDTH_PX, STOREFRONT_ROOMS } from "./tokens";

export type { StorefrontPictureSize };
export type StorefrontScreen = "computer" | "phone";
/** The windows a place is spoken of in: a laptop, and a phone as its browser's bars leave it. */
export const STOREFRONT_SCREEN_WINDOWS = {
  computer: { width: 1440, height: 900 },
  phone: { width: 390, height: 720 },
} as const satisfies Record<StorefrontScreen, StorefrontPictureSize>;
/** Under this width the phone's picture shows. */
export const STOREFRONT_PHONE_PICTURE_BELOW = 768;

/** A picture's width over its height; null while its size is not known. */
function ratio(picture: StorefrontPictureSize | null | undefined): number | null {
  return picture && picture.width > 0 && picture.height > 0 ? picture.width / picture.height : null;
}

// ─── Filled or whole ──────────────────────────────────────────────────────

/** A slide without words or a button of its own is a ready-made banner: its words are drawn in the picture. */
export const storefrontSlideIsReadyMade = (slide: Pick<StorefrontHeroSlide, "heading" | "eyebrow" | "text" | "buttonLabel" | "link" | "product">): boolean =>
  !slide.heading && !slide.eyebrow && !slide.text && !slide.product && !(slide.link && slide.buttonLabel);

/** The same of a banner section. */
export const storefrontBannerIsReadyMade = ({ settings }: Pick<StorefrontSectionOf<"banner">, "settings">): boolean =>
  ![settings.heading, settings.text, settings.eyebrow, settings.cta?.label].some((words) => words?.trim());

/** What is known of a picture: its size, and what lies behind the thing on it (`mediaGroundOf`). */
export interface StorefrontPictureFacts extends StorefrontPictureSize { ground?: MediaGround | null }
type HeroLayout = StorefrontSectionOf<"hero">["settings"]["layout"];

/** Wider than this a picture was made with room for words in it, and they lie there; else it is one thing, and they stand beside it. */
const ROOM_FOR_WORDS = 1.6;
/** A thing photographed on white, or cut out, stands whole beside the words of its slide: white lies on white, and words never on the thing. */
const onWhite = (picture: StorefrontPictureFacts | null | undefined) => picture?.ground === "white" || picture?.ground === "clear";
const isOneThing = (picture: StorefrontPictureFacts | null | undefined, layout: HeroLayout) =>
  onWhite(picture) && (layout === "half" || (ratio(picture) ?? 1) < ROOM_FOR_WORDS);

/** How a slide's picture lies on a screen: as the merchant said; else a ready-made one whole, one thing on white whole, and any other photo filling its frame under the words. */
export const storefrontSlideFit = (slide: StorefrontHeroSlide, screen: StorefrontScreen, layout: HeroLayout, picture?: StorefrontPictureFacts | null): StorefrontPictureFit =>
  (screen === "phone" ? slide.phoneFit ?? slide.fit : slide.fit) ?? (storefrontSlideIsReadyMade(slide) || isOneThing(picture, layout) ? "whole" : "fill");

export const storefrontBannerFit = (section: Pick<StorefrontSectionOf<"banner">, "settings">): StorefrontPictureFit =>
  section.settings.fit ?? (storefrontBannerIsReadyMade(section) ? "whole" : "fill");

/**
 * Whether a row of banners takes the shape of its first picture, not the
 * layout's: a ready-made one shown whole, so nothing is cut and nothing stands
 * beside it. The others stand in the same shape.
 */
export const storefrontHeroOwnShape = (slides: readonly StorefrontHeroSlide[], screen: StorefrontScreen): boolean =>
  slides[0] !== undefined && storefrontSlideIsReadyMade(slides[0]) && storefrontSlideFit(slides[0], screen, "cover") === "whole";
export const storefrontBannerOwnShape = (row: ReadonlyArray<Pick<StorefrontSectionOf<"banner">, "settings">>): boolean =>
  row.length > 0 && row.every(storefrontBannerIsReadyMade) && storefrontBannerFit(row[0]!) === "whole";

/** Whether the header may lie on the home page's first banner: never on a ready-made one, whose own words are up there. */
export const storefrontHeroUnderHeader = (section: StorefrontSection | undefined): boolean => section?.type === "hero" && section.settings.layout === "cover"
  && section.settings.slides.length > 0 && !storefrontHeroOwnShape(section.settings.slides, "computer") && !storefrontHeroOwnShape(section.settings.slides, "phone");

/**
 * On a computer a banner in its own shape is at most this share of the window
 * high: a wide one (16:9 and wider) all of it, so that it runs from edge to
 * edge; a square or an upright one less, so that all of it is seen at once
 * under the header, itself out of focus at its sides.
 */
export const storefrontOwnShapeMost = (shape: number): number => (shape >= 1.7 ? 1 : 0.8);
/** On a phone it is never narrower than a phone's own screen (9:16), and as high as that makes it. */
export const STOREFRONT_OWN_SHAPE_PHONE = 9 / 16;
/** A single picture beside words, in its own shape, is at most this high (px). */
export const STOREFRONT_OWN_PICTURE_MAX_PX = 704;

// ─── The frames ───────────────────────────────────────────────────────────

const clamp = (min: number, value: number, max: number) => Math.min(max, Math.max(min, value));
const REM = 16;
type Theme = Pick<StorefrontThemeDocument, "tokens">;
type High = readonly [min: number, share: number, max: number];
/** The banner's height by its layout: rem, a share of the window, rem (Banner.astro). */
const HERO_HIGH: Record<"cover" | "inset", Record<StorefrontScreen, readonly [low: High, tall: High]>> = {
  cover: { phone: [[20, 0.58, 34], [24, 0.78, 44]], computer: [[24, 0.62, 40], [30, 0.88, 60]] },
  inset: { phone: [[18, 0.52, 30], [22, 0.68, 38]], computer: [[22, 0.54, 36], [28, 0.72, 48]] },
};
const high = ([min, share, max]: High, window: StorefrontPictureSize) => clamp(min * REM, share * window.height, max * REM);
const strip = (window: StorefrontPictureSize) => clamp(12 * REM, 0.18 * window.width, 17 * REM);
const SECTION_WIDTHS = { narrow: 768, wide: 2560 } as const;

/** The page between its margins, for a section of the theme's own width or of the one its style gives it. */
function pageWidth({ tokens }: Theme, window: StorefrontPictureSize, style?: StorefrontSection["style"]): number {
  const [phone, tablet, computer] = STOREFRONT_ROOMS[tokens.room].margin;
  const margin = window.width >= 1024 ? computer : window.width >= 640 ? tablet : phone;
  return Math.min(window.width, style?.width ? SECTION_WIDTHS[style.width] : STOREFRONT_PAGE_WIDTH_PX) - 2 * margin;
}

const PAIR = 8;
const box = (width: number, height: number): StorefrontPictureSize => ({ width, height });
/** A frame in the picture's own shape, as wide as it was. */
const inShape = (frame: StorefrontPictureSize, own: number | null, window: StorefrontPictureSize) => {
  if (!own) return frame;
  return box(frame.width, window.width < STOREFRONT_PHONE_PICTURE_BELOW ? frame.width / Math.max(own, STOREFRONT_OWN_SHAPE_PHONE) : Math.min(frame.width / own, storefrontOwnShapeMost(own) * window.height));
};

function heroFrame(theme: Theme, section: StorefrontSectionOf<"hero">, at: number, window: StorefrontPictureSize, own: number | null): StorefrontPictureSize | null {
  const { layout, tall, slides } = section.settings;
  const phone = window.width < STOREFRONT_PHONE_PICTURE_BELOW;
  const inner = pageWidth(theme, window, section.style);
  const arch = theme.tokens.radius === "arch";
  switch (layout) {
    case "cover":
    case "inset":
      return inShape(box(layout === "cover" ? window.width : inner, high(HERO_HIGH[layout][phone ? "phone" : "computer"][tall ? 1 : 0], window)), own, window);
    case "strip":
      return inShape(box(inner, phone ? inner / 2.5 : strip(window)), own, window);
    case "half": {
      const words = slides[at] !== undefined && !storefrontSlideIsReadyMade(slides[at]);
      const margin = (window.width - pageWidth({ tokens: theme.tokens }, window)) / 2;
      const half = words ? window.width / 2 : window.width;
      const wide = arch ? Math.min(0.76 * half, 34 * REM) : half;
      if (own) {
        const row = inShape(box(window.width, 0), own, window);
        // Beside its words it has half of the row that a ready-made banner before it shaped.
        return !phone && words ? box(half, row.height) : row;
      }
      if (phone) return arch ? box(window.width - 2 * margin, window.width - 2 * margin) : box(window.width, window.width / 1.25);
      return box(wide, clamp(24 * REM, 0.64 * window.height, 42 * REM));
    }
    case "trio": {
      const many = Math.min(slides.length, 3);
      if (at >= 3) return null;
      if (phone) {
        const small = (inner - PAIR) / 2;
        return at === 0 ? inShape(box(inner, inner / 1.6), own, window) : inShape(box(small, small / 1.25), own, window);
      }
      const gap = 12;
      const large = many < 2 ? inner : ((inner - gap) * 2) / 3;
      const whole = own ? inShape(box(large, 0), own, window).height : clamp(20 * REM, 0.31 * window.width, 27 * REM);
      if (at === 0) return box(large, whole);
      return box((inner - gap) / 3, many === 3 ? (whole - gap) / 2 : whole);
    }
  }
}

type BannerSection = StorefrontSectionOf<"banner">;
/** Whether a banner joins the row before it: one layout, its places not yet full, drawn by the store, and one style, as one frame holds the row. */
export const storefrontBannerJoins = (row: readonly BannerSection[], next: BannerSection): boolean => next.settings.layout !== "full" && !next.skin && !row[0]?.skin
  && row[0]?.settings.layout === next.settings.layout && row.length < (next.settings.layout === "two-up" ? 2 : 4)
  && storefrontCanonicalJson(row[0].style ?? {}) === storefrontCanonicalJson(next.style ?? {});

/** The banners a banner shares its row with, itself among them, on a page of these sections. */
export function storefrontBannerRowOf(sections: readonly StorefrontSection[], id: string): BannerSection[] {
  let row: BannerSection[] = [];
  for (const section of sections) {
    if (section.hidden && section.id !== id) continue;
    if (section.type !== "banner") {
      if (row.some((each) => each.id === id)) return row;
      row = [];
    } else if (storefrontBannerJoins(row, section)) row.push(section);
    else {
      if (row.some((each) => each.id === id)) return row;
      row = [section];
    }
  }
  return row.some((each) => each.id === id) ? row : [];
}

/** How a run of banners stands: one alone always spans the page (homepage-sections.ts `bannerRowLayout`). */
export function storefrontBannerRow(layout: StorefrontSectionOf<"banner">["settings"]["layout"], count: number): 1 | 2 | 3 | 4 {
  if (layout === "full" || count <= 1) return 1;
  return layout === "two-up" || count === 2 ? 2 : count === 3 ? 3 : 4;
}

function bannerFrame(inner: number, across: 1 | 2 | 3 | 4, window: StorefrontPictureSize, own: number | null): StorefrontPictureSize {
  const phone = window.width < STOREFRONT_PHONE_PICTURE_BELOW;
  if (across === 1) return inShape(box(inner, phone ? inner / 2.5 : strip(window)), own, window);
  const gap = phone ? PAIR : REM;
  const beside = across === 4 ? (window.width >= 1024 ? 4 : 2) : phone ? 1 : across;
  const width = (inner - gap * (beside - 1)) / beside;
  return inShape(box(width, width / (across === 2 ? 16 / 9 : 4 / 5)), own, window);
}

function mosaicFrame(inner: number, at: number, count: number, window: StorefrontPictureSize): StorefrontPictureSize {
  const rest = count - 1;
  const half = (inner - PAIR) / 2;
  if (window.width < 1024) {
    if (at === 0) return box(inner, (inner * 3) / 4);
    return rest % 2 === 1 && at === rest ? box(inner, inner / 2) : box(half, half);
  }
  if (count === 1) return box(inner, (inner * 5) / 18);
  const row = (inner / 2 - PAIR) / 2;
  if (at === 0 || rest === 1) return box(half, inner / 2);
  return box(rest === 2 || (rest === 3 && at === 1) ? half : (inner - 3 * PAIR) / 4, row);
}

/** A picture that stands beside words by itself: in its own shape, as wide as its place or as high as it may be. */
function aloneFrame(frame: StorefrontPictureSize, own: number | null): StorefrontPictureSize {
  if (!own) return frame;
  const width = Math.min(frame.width, STOREFRONT_OWN_PICTURE_MAX_PX * own);
  return box(width, width / own);
}

/** What a section's frames depend on beside the section itself. */
export interface StorefrontPictureAround {
  /** What is known of the pictures it names. */
  sizeOf?: (mediaId: string) => StorefrontPictureFacts | null | undefined;
  /** The banners in its row, itself among them (a run of banners of one layout). */
  row?: ReadonlyArray<StorefrontSectionOf<"banner">>;
}

/** One picture of a section, in its place. */
export interface StorefrontPicturePlace {
  /** The screens that show it (a banner's phone picture only a phone). */
  screens: readonly StorefrontScreen[];
  /** Its frame in a window, in px; `filled`: as it would be round a picture that fills it, whatever is in it. */
  frame(window: StorefrontPictureSize, filled?: boolean): StorefrontPictureSize | null;
  /** How it lies there now on a screen. */
  fit(screen: StorefrontScreen): StorefrontPictureFit;
  /**
   * `ready`: a ready-made banner, of which a cut may take words away. `words`:
   * the merchant's words lie on it, so a photo is cut as they need it, and long
   * ones make its frame higher. `thing`: one thing on white, whole in the room
   * the words beside it leave.
   */
  kind: "ready" | "words" | "thing" | "picture";
  /** It always fills its place (behind a section): no choice between the two. */
  only?: "fill";
  /** Phones can have a picture of their own here. */
  phonePicture?: true;
}

type Place = Omit<StorefrontPicturePlace, "screens"> & { screens?: readonly StorefrontScreen[] };
const BOTH = ["computer", "phone"] as const;
const PATH = /^(?:(?:settings\.)?(slides|cards|tiles)\.(\d+)\.(image|phoneImage|mediaId)|(?:settings\.)?(mediaId)|style\.(image|phoneImage))$/;

/** The picture a section names at a path (`slides.0.image`, `tiles.2.mediaId`, `mediaId`, `style.image`); null where it draws none. */
export function storefrontPicturePlace(theme: Theme, section: StorefrontSection, path: string, around: StorefrontPictureAround = {}): StorefrontPicturePlace | null {
  const place = placeOf(theme, section, path, around);
  return place && { screens: BOTH, ...place };
}

function placeOf(theme: Theme, section: StorefrontSection, path: string, { sizeOf, row }: StorefrontPictureAround): Place | null {
  const [, list, index, listKey, , styleKey] = PATH.exec(path) ?? [];
  const at = Number(index ?? 0);
  const inner = (window: StorefrontPictureSize) => pageWidth(theme, window, section.style);
  const shapeOf = (mediaId: string | null | undefined) => ratio(mediaId ? sizeOf?.(mediaId) : null);
  if (styleKey) {
    // As high as the section's own words and goods make it: said for a section of middling height.
    return { screens: styleKey === "phoneImage" ? ["phone"] : section.style?.phoneImage ? ["computer"] : BOTH, kind: "words", only: "fill", fit: () => "fill",
      frame: (window) => box(window.width, window.width < STOREFRONT_PHONE_PICTURE_BELOW ? window.width * 1.25 : window.width / 2.4) };
  }
  const alone = (settings: { mediaId?: string | null; fit?: StorefrontPictureFit }, frameIn: (window: StorefrontPictureSize) => StorefrontPictureSize): Place => ({
    kind: "picture",
    fit: () => settings.fit ?? "fill",
    frame: (window, filled) => aloneFrame(frameIn(window), !filled && settings.fit === "whole" ? shapeOf(settings.mediaId) : null),
  });
  const beside = (window: StorefrontPictureSize, from: number, share: number, of: number, phoneWidth: number) =>
    (window.width < from ? phoneWidth : ((inner(window) - 48) * share) / of);
  switch (section.type) {
    case "hero": {
      const slide = section.settings.slides[at];
      if (list !== "slides" || !slide) return null;
      const ready = storefrontSlideIsReadyMade(slide);
      const factsOn = (screen: StorefrontScreen) => { const shown = screen === "phone" ? slide.phoneImage ?? slide.image : slide.image; return shown ? sizeOf?.(shown) : null; };
      const fitOn = (screen: StorefrontScreen) => storefrontSlideFit(slide, screen, section.settings.layout, factsOn(screen));
      const thing = !ready && section.settings.layout !== "half" && BOTH.every((screen) => fitOn(screen) === "whole" && onWhite(factsOn(screen)));
      return {
        screens: listKey === "phoneImage" ? ["phone"] : slide.phoneImage ? ["computer"] : BOTH,
        kind: ready ? "ready" : thing ? "thing" : "words",
        ...(listKey === "image" && !slide.phoneImage ? { phonePicture: true as const } : {}),
        fit: fitOn,
        frame(window, filled) {
          const screen: StorefrontScreen = window.width < STOREFRONT_PHONE_PICTURE_BELOW ? "phone" : "computer";
          const visible = section.settings.slides.filter((each) => !each.hidden);
          const mediaOf = (each: StorefrontHeroSlide | undefined) => (screen === "phone" ? each?.phoneImage ?? each?.image : each?.image);
          const place = visible.indexOf(slide);
          // Two small ones beside each other on a phone take the first of them for both.
          const shape = screen === "phone" && section.settings.layout === "trio" && place > 0 ? visible[1] : visible[0];
          // Filled, the one that gives the row its shape has the layout's; the others follow it still.
          const own = !(filled && shape === slide) && storefrontHeroOwnShape(visible, screen);
          // A ready-made banner never stands in a look's arch: the size to make one in is the row's own.
          const drawn = filled && ready && fitOn(screen) === "whole" ? { tokens: { ...theme.tokens, radius: "round" as const } } : theme;
          return heroFrame(drawn, { ...section, settings: { ...section.settings, slides: visible } }, Math.max(place, 0), window, own ? shapeOf(mediaOf(shape)) : null);
        },
      };
    }
    case "banner": {
      const banners = row?.length ? row : [section];
      const own = storefrontBannerOwnShape(banners) ? shapeOf(banners[0]!.settings.mediaId) : null;
      return {
        kind: storefrontBannerIsReadyMade(section) ? "ready" : storefrontBannerFit(section) === "whole" && onWhite(section.settings.mediaId ? sizeOf?.(section.settings.mediaId) : null) ? "thing" : "words",
        fit: () => storefrontBannerFit(section),
        frame: (window, filled) => bannerFrame(inner(window), storefrontBannerRow(section.settings.layout, banners.length), window, filled && banners[0]!.id === section.id ? null : own),
      };
    }
    case "banner_mosaic": {
      const tiles = section.settings.tiles.filter((tile) => !tile.hidden);
      const tile = section.settings.tiles[at];
      if (list !== "tiles" || !tile) return null;
      return { kind: "ready", fit: () => tile.fit ?? "fill", frame: (window) => mosaicFrame(inner(window), Math.max(tiles.indexOf(tile), 0), Math.max(tiles.length, 1), window) };
    }
    case "shop_by": {
      const card = section.settings.cards[at];
      if (list !== "cards" || !card) return null;
      const count = section.settings.cards.filter((each) => !each.hidden).length;
      return { kind: "picture", fit: () => card.fit ?? "fill", frame(window) {
        const across = window.width < 640 ? 2 : window.width < 1024 ? 3 : count >= 4 ? 4 : count === 3 ? 3 : 2;
        const width = (inner(window) - PAIR * (across - 1)) / across;
        return box(width, width);
      } };
    }
    case "lookbook":
      return alone(section.settings, (window) => {
        const width = beside(window, 1024, 744, 1328, window.width);
        return box(width, section.settings.photo === "square" ? width : width * 1.25);
      });
    case "editorial":
      return section.settings.layout === "image-with-text"
        ? alone(section.settings, (window) => { const width = beside(window, 768, 744, 1184, window.width); return box(width, width / 1.5); })
        : null;
    case "newsletter":
      return alone(section.settings, (window) => { const width = beside(window, 768, 1, 2, inner(window)); return box(width, width / 1.5); });
    case "video":
      // The player's own shape: a cover never changes it.
      return { kind: "picture", fit: () => section.settings.fit ?? "fill", frame: (window) => box(inner(window), (inner(window) * 9) / 16) };
    default:
      return null;
  }
}

// ─── What suits a place ───────────────────────────────────────────────────

/** To the next number one remembers: 1770 is 1800, 344 is 340. */
const tidy = (px: number) => { const step = px >= 1000 ? 100 : px >= 400 ? 50 : 10; return Math.ceil((px - step * 0.1) / step) * step; };
function sized({ width, height }: StorefrontPictureSize, density: number): StorefrontPictureSize {
  const wide = tidy(width * density);
  const exact = (wide * height) / width;
  // A round height, where it is still the place's shape.
  const round = [100, 50, 10].map((step) => Math.round(exact / step) * step).find((near) => near > 0 && Math.abs(near / exact - 1) < 0.02);
  return box(wide, round ?? Math.round(exact));
}

/** The size a picture for this frame is best made in: sharp on the screens that show it, and never larger than the store keeps. */
export function storefrontPictureWanted(frame: StorefrontPictureSize, screen: StorefrontScreen): StorefrontPictureSize {
  return sized(frame, screen === "phone" ? 2.5 : clamp(1.25, 1800 / frame.width, 2));
}

/** What is wrong with a picture in its place, the worst first; null where nothing is, and never of a picture in the size the place asks for. */
export type StorefrontPictureProblem = "sides" | "ends" | "small" | "phone";

/** Of a ready-made banner nearly nothing may be cut; a photo may lose this much of itself. */
const CUT_ALLOWED = { ready: 0.05, picture: 0.34, words: 1, thing: 1 } as const;
/** Drawn larger than its file by more than this it is seen to be soft (a phone's screen has two to three dots to a px). */
const STRETCH_ALLOWED = { computer: 1.15, phone: 0.75 } as const;
/** A ready-made banner this wide is a thin line on a phone, and so are its words. */
const THIN_ON_PHONE = 1.7;

export function storefrontPictureProblem(place: StorefrontPicturePlace, picture: StorefrontPictureSize | null | undefined, screens: readonly StorefrontScreen[] = place.screens): StorefrontPictureProblem | null {
  if (!picture || !ratio(picture)) return null;
  let small = false;
  let cut: "sides" | "ends" | null = null;
  // The size to make one in is the first screen's; the other's frame may cut even that.
  const lead = place.screens[0] && place.frame(STOREFRONT_SCREEN_WINDOWS[place.screens[0]], true);
  for (const screen of screens) {
    const frame = place.frame(STOREFRONT_SCREEN_WINDOWS[screen]);
    if (!frame) continue;
    const asked = lead ? 1 - Math.min(ratio(lead)!, ratio(frame)!) / Math.max(ratio(lead)!, ratio(frame)!) : 0;
    const [across, down] = [frame.width / picture.width, frame.height / picture.height];
    const whole = place.fit(screen) === "whole";
    const scale = whole ? Math.min(across, down) : Math.max(across, down);
    if (scale > STRETCH_ALLOWED[screen]) small = true;
    if (!whole && !place.only && 1 - Math.min(across, down) / scale > Math.max(CUT_ALLOWED[place.kind], asked + 0.05)) cut ??= across < down ? "sides" : "ends";
  }
  if (cut) return cut;
  if (small) return "small";
  return place.phonePicture && place.kind === "ready" && screens.includes("phone") && ratio(picture)! > THIN_ON_PHONE && place.fit("phone") === "whole" ? "phone" : null;
}

/** The logo three times as sharp as the header draws it, in numbers easy to hand to a designer: its width is the theme's, its height the header's (44 px). */
export const storefrontLogoWanted = (logoWidth: number): StorefrontPictureSize => ({ width: Math.ceil((logoWidth * 3) / 50) * 50, height: 150 });

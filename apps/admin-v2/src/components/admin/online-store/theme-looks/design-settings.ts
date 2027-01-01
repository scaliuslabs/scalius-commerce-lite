/**
 * Every choice of a theme that is made by pressing a picture: where it stands
 * in the document, its choices in order, and the group it is shown in. The
 * Design tab, a part pressed in the preview and the check that no two choices
 * look alike all read this one list. Words: i18n/theme-design.ts; pictures:
 * choice-drawings.tsx.
 */
import type { ThemePreviewPart } from "@scalius/shared/theme-editor-bridge";
import {
  STOREFRONT_CART_SIGNS, STOREFRONT_ICON_LINE_IDS, STOREFRONT_PICTURE_FITS,
  STOREFRONT_ACROSS, STOREFRONT_ACROSS_PHONE, STOREFRONT_BUTTON_EFFECTS, STOREFRONT_BUTTON_SHAPES, STOREFRONT_CARD_BUTTONS, STOREFRONT_CARD_LINES,
  STOREFRONT_CARD_PRICES, STOREFRONT_CARD_SHAPES, STOREFRONT_CARD_WORDS, STOREFRONT_CART_AFTER, STOREFRONT_COLOR_SCHEMES, STOREFRONT_FOOTER_TONES,
  STOREFRONT_FOOTER_VARIANTS, STOREFRONT_GAP_IDS, STOREFRONT_HEADER_MENUS, STOREFRONT_HEADER_TALKS, STOREFRONT_HEADER_TONES, STOREFRONT_HEADER_VARIANTS,
  STOREFRONT_IMAGE_RATIOS, STOREFRONT_LISTING_FILTERS, STOREFRONT_LISTING_GROUPS, STOREFRONT_LISTING_HEADS, STOREFRONT_LISTING_MORE, STOREFRONT_LISTING_VARIANTS,
  STOREFRONT_MOBILE_NAV_VARIANTS, STOREFRONT_OPTION_COLOURS, STOREFRONT_OPTION_WORDS, STOREFRONT_PHONE_MENUS, STOREFRONT_PHOTO_FITS, STOREFRONT_PHOTO_GROUNDS,
  STOREFRONT_PRODUCT_AMOUNTS, STOREFRONT_PRODUCT_BARS, STOREFRONT_PRODUCT_BUTTONS, STOREFRONT_PRODUCT_DETAILS, STOREFRONT_PRODUCT_DETAILS_AT,
  STOREFRONT_PRODUCT_FACTS, STOREFRONT_PRODUCT_PHONE_PHOTOS, STOREFRONT_PRODUCT_PHOTOS, STOREFRONT_PRODUCT_WIDTHS, STOREFRONT_ROOM_IDS, STOREFRONT_SECOND_BUTTONS,
  STOREFRONT_THEME_RADII, STOREFRONT_TITLES, STOREFRONT_TITLE_SIDES, STOREFRONT_TYPE_PAIRINGS,
  storefrontBlockSwitch,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { setColorScheme } from "../theme-settings";

type Theme = StorefrontThemeDocument;
export type DesignValue = string | number | boolean;
export type DesignGroupId = "start" | "text" | "header" | "cards" | "category" | "product" | "ends" | "dark";

export interface DesignSetting {
  group: DesignGroupId;
  /** Where its value stands in the document. */
  path: readonly string[];
  values: readonly DesignValue[];
  /** Pictures beside each other. */
  across: 2 | 3 | 4 | 5;
  /** Shown under "More". */
  more?: true;
  /** Seen on one device only: choosing it shows that one. */
  device?: "phone" | "desktop";
  /** The part of the page on which it is seen: choosing it brings that part into view, and opens it. None: every part of the page shows it. */
  at?: ThemePreviewPart;
  /** It has a line of help (`<id>.help`). */
  help?: true;
  /** What a theme that says nothing has. `null`: the choice that says so ("Automatic") leaves the setting out. */
  unset?: DesignValue | null;
}

const YES_NO = [false, true] as const;
const token = (key: string) => ["tokens", key];
const card = (key: string) => ["blocks", "card", "settings", key];
const product = (key: string) => ["blocks", "product", key];
const listing = (key: string) => ["blocks", "listing", key];
const header = (key: string) => ["blocks", "header", "settings", key];
const ids = <Id extends string>(variants: Record<Id, unknown>) => Object.keys(variants) as Id[];

export const DESIGN_SETTINGS = {
  letters: { group: "start", path: token("typography"), values: STOREFRONT_TYPE_PAIRINGS, across: 5 },
  buttonShape: { group: "start", path: token("buttonShape"), values: STOREFRONT_BUTTON_SHAPES, across: 3 },
  corners: { group: "start", path: token("radius"), values: STOREFRONT_THEME_RADII, across: 3, at: "cards" },

  titles: { group: "text", path: token("titles"), values: STOREFRONT_TITLES, across: 3 },
  titleSide: { group: "text", path: token("titleSide"), values: STOREFRONT_TITLE_SIDES, across: 2 },
  capitals: { group: "text", path: token("capitals"), values: YES_NO, across: 2 },
  room: { group: "text", path: token("room"), values: STOREFRONT_ROOM_IDS, across: 3 },
  buttonEffect: { group: "text", path: token("buttonEffect"), values: STOREFRONT_BUTTON_EFFECTS, across: 3, device: "desktop", help: true },

  header: { group: "header", path: ["blocks", "header", "variant"], values: ids(STOREFRONT_HEADER_VARIANTS), across: 2, at: "top" },
  headerTone: { group: "header", path: token("headerTone"), values: STOREFRONT_HEADER_TONES, across: 3, help: true, at: "header" },
  headerOver: { group: "header", path: header("over"), values: YES_NO, across: 2, help: true, at: "top" },
  menu: { group: "header", path: header("menu"), values: STOREFRONT_HEADER_MENUS, across: 3, device: "desktop", at: "menu" },
  phoneMenu: { group: "header", path: header("phoneMenu"), values: STOREFRONT_PHONE_MENUS, across: 3, device: "phone", at: "menu" },
  phoneBar: { group: "header", path: ["blocks", "mobileNav", "variant"], values: ids(STOREFRONT_MOBILE_NAV_VARIANTS), across: 2, device: "phone", at: "top" },
  cartSign: { group: "header", path: token("cartSign"), values: STOREFRONT_CART_SIGNS, across: 3, unset: "bag", at: "top" },
  iconLine: { group: "header", path: token("iconLine"), values: STOREFRONT_ICON_LINE_IDS, across: 3, unset: "normal", at: "top", help: true },
  talk: { group: "header", path: header("talk"), values: STOREFRONT_HEADER_TALKS, across: 3, more: true, help: true, at: "top" },

  cardShape: { group: "cards", path: card("shape"), values: STOREFRONT_CARD_SHAPES, across: 4, at: "cards" },
  photoShape: { group: "cards", path: token("imageRatio"), values: STOREFRONT_IMAGE_RATIOS, across: 4, help: true, at: "cards" },
  photoGround: { group: "cards", path: token("photoGround"), values: STOREFRONT_PHOTO_GROUNDS, across: 3, at: "cards", help: true },
  photoFit: { group: "cards", path: token("photoFit"), values: STOREFRONT_PHOTO_FITS, across: 2, help: true, at: "cards" },
  cardButton: { group: "cards", path: card("button"), values: STOREFRONT_CARD_BUTTONS, across: 4, at: "cards" },
  across: { group: "cards", path: token("across"), values: STOREFRONT_ACROSS, across: 4, device: "desktop", at: "cards" },
  gap: { group: "cards", path: token("gap"), values: STOREFRONT_GAP_IDS, across: 3, at: "cards" },
  cardPrice: { group: "cards", path: card("price"), values: STOREFRONT_CARD_PRICES, across: 3, more: true, at: "cards" },
  cardWords: { group: "cards", path: card("words"), values: STOREFRONT_CARD_WORDS, across: 2, more: true, at: "cards" },
  cardLine: { group: "cards", path: card("line"), values: STOREFRONT_CARD_LINES, across: 3, more: true, help: true, at: "cards" },
  acrossPhone: { group: "cards", path: token("acrossPhone"), values: STOREFRONT_ACROSS_PHONE, across: 2, more: true, device: "phone", at: "cards" },

  listing: { group: "category", path: ["blocks", "listing", "layout", "variant"], values: ids(STOREFRONT_LISTING_VARIANTS), across: 3, help: true, at: "top" },
  filters: { group: "category", path: listing("filters"), values: STOREFRONT_LISTING_FILTERS, across: 3, device: "desktop", help: true, at: "top" },
  listingHead: { group: "category", path: listing("head"), values: STOREFRONT_LISTING_HEADS, across: 3, help: true, at: "top" },
  listingGroups: { group: "category", path: listing("groups"), values: STOREFRONT_LISTING_GROUPS, across: 3, help: true, at: "top" },
  categoryPhotos: { group: "category", path: listing("photos"), values: ["auto", ...STOREFRONT_PICTURE_FITS], across: 3, unset: null, help: true, at: "top" },
  listingMore: { group: "category", path: listing("more"), values: STOREFRONT_LISTING_MORE, across: 3, at: "footer" },

  photos: { group: "product", path: product("photos"), values: STOREFRONT_PRODUCT_PHOTOS, across: 3, device: "desktop", at: "photos" },
  photoSize: { group: "product", path: product("width"), values: STOREFRONT_PRODUCT_WIDTHS, across: 3, device: "desktop", at: "photos" },
  optionWords: { group: "product", path: product("optionWords"), values: STOREFRONT_OPTION_WORDS, across: 4, at: "options" },
  optionColors: { group: "product", path: product("optionColours"), values: STOREFRONT_OPTION_COLOURS, across: 3, help: true, at: "options" },
  details: { group: "product", path: product("details"), values: STOREFRONT_PRODUCT_DETAILS, across: 4, help: true, at: "details" },
  detailsAt: { group: "product", path: product("detailsAt"), values: STOREFRONT_PRODUCT_DETAILS_AT, across: 2, device: "desktop", at: "details" },
  buyButtons: { group: "product", path: product("buttons"), values: STOREFRONT_PRODUCT_BUTTONS, across: 3, at: "buttons" },
  secondButton: { group: "product", path: token("secondButton"), values: STOREFRONT_SECOND_BUTTONS, across: 2, help: true, at: "buttons" },
  facts: { group: "product", path: product("facts"), values: STOREFRONT_PRODUCT_FACTS, across: 4, more: true, help: true, at: "photos" },
  buyNow: { group: "product", path: product("buyNow"), values: YES_NO, across: 2, more: true, at: "buttons" },
  amount: { group: "product", path: product("amount"), values: STOREFRONT_PRODUCT_AMOUNTS, across: 3, more: true, at: "buttons" },
  sum: { group: "product", path: product("sum"), values: YES_NO, across: 2, more: true, help: true, at: "buttons" },
  phonePhotos: { group: "product", path: product("phonePhotos"), values: STOREFRONT_PRODUCT_PHONE_PHOTOS, across: 4, more: true, device: "phone", at: "photos" },
  bar: { group: "product", path: product("bar"), values: STOREFRONT_PRODUCT_BARS, across: 3, more: true, at: "details" },

  cartAfter: { group: "ends", path: ["blocks", "cart", "after"], values: STOREFRONT_CART_AFTER, across: 2, at: "added" },
  footer: { group: "ends", path: ["blocks", "footer", "variant"], values: ids(STOREFRONT_FOOTER_VARIANTS), across: 3, at: "footer" },
  footerTone: { group: "ends", path: ["blocks", "footer", "settings", "tone"], values: STOREFRONT_FOOTER_TONES, across: 4, at: "footer" },

  scheme: { group: "dark", path: token("colorScheme"), values: STOREFRONT_COLOR_SCHEMES, across: 3 },
} as const satisfies Record<string, DesignSetting>;

export type DesignSettingId = keyof typeof DESIGN_SETTINGS;
/** One of a setting's choices. */
export type DesignChoice<Id extends DesignSettingId> = (typeof DESIGN_SETTINGS)[Id]["values"][number];

/** The groups with a name of their own, in the order they are listed. */
export const DESIGN_GROUPS = ["text", "header", "cards", "category", "product", "ends", "dark"] as const satisfies readonly DesignGroupId[];

export const designSettingsOf = (group: DesignGroupId): DesignSettingId[] =>
  (Object.keys(DESIGN_SETTINGS) as DesignSettingId[]).filter((id) => DESIGN_SETTINGS[id].group === group);

/** The setting whose value stands at a path of the document, if it is one of these. */
export function designSettingAt(path: readonly string[]): { id: DesignSettingId; values: readonly DesignValue[] } | null {
  const id = (Object.keys(DESIGN_SETTINGS) as DesignSettingId[]).find((each) => DESIGN_SETTINGS[each].path.join("/") === path.join("/"));
  return id ? { id, values: DESIGN_SETTINGS[id].values } : null;
}

export function designValue(theme: Theme, id: DesignSettingId): DesignValue {
  const value = DESIGN_SETTINGS[id].path.reduce<unknown>((part, key) => (part as Record<string, unknown>)[key], theme) as DesignValue | undefined;
  const { unset, values }: DesignSetting = DESIGN_SETTINGS[id];
  return value ?? (unset === null ? values[0]! : unset!);
}

/** The theme with one choice made; a block's other variant keeps the settings both have. */
export function withDesignValue(theme: Theme, id: DesignSettingId, value: DesignValue): Theme {
  // Dark pages bring dark colours with them.
  if (id === "scheme") return setColorScheme(theme, value as "light" | "dark" | "system");
  const { path, unset, values }: DesignSetting = DESIGN_SETTINGS[id];
  const left = unset === null && value === values[0];
  const put = (part: unknown, at: number): unknown => {
    const key = path[at]!;
    const whole = part as Record<string, unknown>;
    if (at === path.length - 1) {
      if (left) return Object.fromEntries(Object.entries(whole).filter(([each]) => each !== key));
      return key === "variant" ? storefrontBlockSwitch(path[at - 1] === "layout" ? "listing" : path[at - 1] as "header", whole as never, value as string) : { ...whole, [key]: value };
    }
    return { ...whole, [key]: put(whole[key], at + 1) };
  };
  return put(theme, 0) as Theme;
}

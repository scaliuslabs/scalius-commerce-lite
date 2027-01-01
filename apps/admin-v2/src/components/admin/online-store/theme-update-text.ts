/**
 * What an item of a theme update changes, as the merchant knows it: the
 * place by its heading or name, the setting and its choices by the labels
 * the theme editor shows. An item nothing here has a name for is named by
 * its place alone; a key of the document is never shown.
 */
import { isStorefrontAppSection, type StorefrontSection, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeDesignMessages } from "~/i18n/theme-design";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import { themeSettingMessages } from "~/i18n/theme-settings";
import { themeUpdateMessages } from "~/i18n/theme-update";
import type { ThemeApp, ThemeAppSettingField } from "~/lib/api-query-options/online-store";
import { blockLabelScope, sectionLabelScope, type LabelScope } from "./schema-form/label-keys";
import { settingLabelKey } from "./schema-form/labels";
import { COLOR_ROLE_TOKEN } from "./theme-settings";
import { SECTION_STYLE_LABEL_SCOPE } from "./schema-form/registry-forms";
import { designSettingAt } from "./theme-looks/design-settings";

export interface UpdatePlace {
  /** The section, or the part of the theme. */
  place: string;
  /** The setting's label; null when it has none (the place says it). */
  setting: string | null;
  /** A value's name: a choice's label, a switch, a number, the merchant's own words. Null: nothing here names it. */
  value: (value: unknown) => string | null;
}

interface Item {
  area: string;
  change: string;
  path: readonly string[];
  mine?: unknown;
  theirs?: unknown;
}

type EditorKey = keyof (typeof themeEditorFull)["en"];
type DesignKey = keyof (typeof themeDesignMessages)["en"];
type StoreKey = keyof (typeof onlineStoreMessages)["en"];

const BLOCK_AREAS: Record<string, EditorKey> = {
  topBar: "area_announcement", header: "area_header", navigation: "area_navigation", mobileNav: "area_navigation",
  footer: "area_footer", card: "area_productCard", listing: "area_listing", product: "area_productPage",
  checkout: "area_buyerPages", receipt: "area_buyerPages", account: "area_buyerPages",
};
const SKIN_AREAS: Record<string, EditorKey> = {
  header: "area_header", footer: "area_footer", product_card: "area_productCard", product_main: "area_productPage", listing_main: "area_listing",
};
const COLOR_LABELS: Record<string, StoreKey> = {
  [COLOR_ROLE_TOKEN.background]: "colorBackground", [COLOR_ROLE_TOKEN.text]: "colorText",
  [COLOR_ROLE_TOKEN.buttons]: "colorButtons", [COLOR_ROLE_TOKEN.buttonText]: "colorButtonText",
  [COLOR_ROLE_TOKEN.highlight]: "colorHighlight", [COLOR_ROLE_TOKEN.highlightText]: "colorHighlightText",
};

/** Stored text nobody wrote: a choice's value, an id, a path. */
const CODE = /^(?:[a-z][\w.:-]*|\/.*)$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether nothing is set, however it is written. */
export const isUnset = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

export function useUpdatePlace(theme: StorefrontThemeDocument, apps: readonly ThemeApp[], sectionName: (section: StorefrontSection) => string): (item: Item) => UpdatePlace {
  const t = useMessages(onlineStoreMessages);
  const words = useMessages(themeUpdateMessages);
  const editor = useMessages(themeEditorFull);
  const settings = useMessages(themeSettingMessages);
  const design = useMessages(themeDesignMessages);

  const plain = (value: unknown): string | null => {
    if (typeof value === "boolean") return words(value ? "on" : "off");
    if (typeof value === "number") return String(value);
    return typeof value === "string" && value.trim() !== "" && !CODE.test(value) ? value : null;
  };
  const appField = (field: ThemeAppSettingField | undefined): Pick<UpdatePlace, "setting" | "value"> => ({
    setting: field?.label ?? null,
    value: (value) => field?.options?.find((option) => option.value === value)?.label ?? plain(value),
  });
  /** A setting of the store's own forms, by its path in them. */
  const own = (scope: LabelScope, path: readonly string[]): Pick<UpdatePlace, "setting" | "value"> => {
    const at = path.join(".");
    const named = (key: ReturnType<typeof settingLabelKey>) => (key ? settings(key) : null);
    /** A choice's name without what the form explains after it ("Open: large cards ..."); a list member's by the kind it is. */
    const choice = (value: string) => named(settingLabelKey(scope, at, value) ?? settingLabelKey(scope, `${at}.kind`, value))?.split(": ")[0] ?? null;
    return { setting: at === "" ? null : named(settingLabelKey(scope, at)), value: (value) => (typeof value === "string" || typeof value === "number" ? choice(String(value)) : null) ?? plain(value) };
  };
  /** A setting of the Design tab, by its path in the document. */
  const pictured = (path: readonly string[]): Pick<UpdatePlace, "setting" | "value"> | null => {
    const found = designSettingAt(path);
    if (!found) return null;
    return {
      setting: design(found.id as DesignKey),
      value: (value) => (found.values.some((each) => each === value) ? design(`${found.id}.${String(value)}` as DesignKey) : plain(value)),
    };
  };
  const unnamed: Pick<UpdatePlace, "setting" | "value"> = { setting: null, value: plain };

  return ({ area, path, mine, theirs }) => {
    if (area === "home") {
      const [, id, part, ...rest] = path;
      const section = theme.pages.home.find((each) => each.id === id) ?? [mine, theirs].find((each): each is StorefrontSection => isRecord(each) && each.id === id);
      const place = section ? sectionName(section) : editor("page_home");
      if (!section || part === undefined) return { place, ...unnamed };
      if (part === "skin") {
        const skin = apps.flatMap((app) => app.skins).find((each) => each.key === (section as { skin?: { app: string } }).skin?.app);
        return rest[0] === "values" && rest.length > 1 ? { place, ...appField(skin?.settings.find((field) => field.key === rest[1])) } : { place, ...unnamed, setting: words("design") };
      }
      if (part === "style") return { place, ...own(SECTION_STYLE_LABEL_SCOPE, rest) };
      if (part !== "settings") return { place, ...unnamed };
      if (isStorefrontAppSection(section)) {
        const declared = apps.flatMap((app) => app.sections).find((each) => each.key === section.settings.app);
        return { place, ...appField(declared?.settings.find((field) => field.key === rest[1])) };
      }
      return { place, ...own(sectionLabelScope(section.type), rest) };
    }
    if (area === "tokens") {
      const [, token = "", color = ""] = path;
      if (token === "colors" || token === "darkColors") return { place: editor("area_colors"), ...unnamed, setting: COLOR_LABELS[color] ? t(COLOR_LABELS[color]) : null };
      return { place: editor(token === "typography" ? "area_typography" : token.startsWith("color") ? "area_colors" : "area_style"), ...(pictured(path) ?? unnamed) };
    }
    if (area === "skins") {
      const [, unit = "", part, key] = path;
      const place = editor(SKIN_AREAS[unit] ?? "area_template");
      const skin = apps.flatMap((app) => app.skins).find((each) => each.key === theme.apps?.skins?.[unit as "header"]?.app);
      return part === "values" && key ? { place, ...appField(skin?.settings.find((field) => field.key === key)) } : { place, ...unnamed, setting: words("design") };
    }
    if (area === "blocks") {
      const [, slot = "", part, ...rest] = path;
      const variant = (theme.blocks as unknown as Record<string, { variant?: string } | undefined>)[slot]?.variant ?? "";
      const place = editor(BLOCK_AREAS[slot] ?? "area_template");
      return { place, ...(pictured(path) ?? (part === "settings" ? own(blockLabelScope(slot, variant), rest) : unnamed)) };
    }
    return { place: editor("area_buyerPages"), ...unnamed };
  };
}

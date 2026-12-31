// Switching the store's theme (a built-in template or an app's) without
// losing the merchant's work. The server applies a switch (it keeps the draft
// it replaces as a restore point and the theme it leaves as that theme's
// remembered design); the theme window shows the same plan before the merchant
// takes it. Contract: ../storefront-theme.md, "Switching themes".
import { applyStorefrontAppTemplate, applyStorefrontAppTemplateCarry, type StorefrontAppTemplateTheme } from "./app-templates";
import {
  storefrontHomeIsOwn,
  storefrontThemeLook,
  storefrontTemplateHome,
  storefrontThemeTemplateKey,
  storefrontThemeWithContentCarry,
  storefrontThemeWithDesign,
  storefrontThemeWithoutTemplateWords,
  type StorefrontHomeCarry,
} from "./content";
import type { StorefrontThemeDocument } from "./document";
import { storefrontPartWords } from "./app-references";
import { parsePluginSurfaceKey } from "../plugins/storefront";
import type { StorefrontSection } from "./sections";
import { storefrontThemeWithLogoSeen, type StorefrontLogoDrawing } from "./logo-on-header";
import { STOREFRONT_TEMPLATE_IDS, type StorefrontStartId, type StorefrontTemplateId } from "./starts";
import { DEFAULT_STOREFRONT_THEME, storefrontTemplateTheme } from "./templates";
import { storefrontCanonicalJson } from "./fingerprint";
import type { StorefrontThemeTokens } from "./tokens";

/** The template a switch goes to: a built-in one (in `start`, else as it is), or an app's (its theme read against this store, and which release of it). */
export type StorefrontTemplateChoice =
  | { kind: "core"; key: StorefrontTemplateId; start?: StorefrontStartId | undefined }
  | { kind: "app"; key: string; theme: StorefrontAppTemplateTheme; release?: string | undefined };

/**
 * The homepage after a switch: the merchant's sections as they stand, in the
 * new look (`keep`); the new theme's own, with his words and pictures in it
 * (`new`); or the design he last had there, with its homepage (`remembered`).
 */
export const STOREFRONT_SWITCH_HOMES = ["keep", "new", "remembered"] as const;
export type StorefrontSwitchHome = (typeof STOREFRONT_SWITCH_HOMES)[number];

/** What a switch does to the homepage, by section id. */
export interface StorefrontTemplateSwitchPlan {
  /** The template the store leaves and the one it goes to. */
  from: string;
  to: string;
  home: StorefrontSwitchHome;
  /** The merchant's sections whose content a section of the new homepage takes. */
  moved: StorefrontHomeCarry["moved"];
  /** The merchant's sections kept on the new homepage, hidden (ids there). */
  kept: string[];
  /** The merchant's sections that leave the homepage and stay with `from` (ids on the current homepage). */
  left: string[];
}

/**
 * The homepages a merchant may choose from when he goes to `choice`, and the
 * one he gets when he does not: the design he had there, else his own
 * homepage once he made one, else the new theme's. The server and the window
 * that asks both read it here. `remembered` is the design the store keeps for
 * that template (its start is enough); another start than its own is a design
 * of its own. `fromHome` is the homepage the current template starts with,
 * where it is an app's (null: no app offers it any more).
 */
export function storefrontSwitchHomes(
  current: StorefrontThemeDocument,
  choice: Pick<Extract<StorefrontTemplateChoice, { kind: "core" }>, "start"> & { key: string },
  { remembered = null, fromHome = storefrontTemplateHome(current) }: { remembered?: { start?: string | null | undefined } | null; fromHome?: readonly StorefrontSection[] | null | undefined } = {},
): { homes: StorefrontSwitchHome[]; home: StorefrontSwitchHome } {
  const there = remembered !== null && storefrontThemeTemplateKey(current) !== choice.key && (choice.start === undefined || choice.start === remembered.start);
  const homes: StorefrontSwitchHome[] = [
    ...(there ? ["remembered" as const] : []),
    ...(storefrontHomeIsOwn(current.pages.home, fromHome) ? ["keep" as const] : []),
    "new",
  ];
  return { homes, home: homes[0]! };
}

/** What a caller knows of the theme the store leaves, when it is an app's. */
type LeftTheme = Pick<StorefrontAppTemplateTheme, "sections" | "blocks" | "tokens">;

/**
 * The document with light or dark, and the buyers' switch, as the merchant
 * chose them, each by itself. What stands as the look he leaves brought it he
 * did not choose: a dark look's own dark would else stay on every look after it.
 */
function withChosenScheme(current: StorefrontThemeDocument, fromTheme: LeftTheme | null | undefined): StorefrontThemeDocument {
  const from = STOREFRONT_TEMPLATE_IDS.find((id) => id === storefrontThemeTemplateKey(current));
  const brought: Pick<StorefrontThemeTokens, "colorScheme" | "colorSchemeToggle"> | undefined = from ? storefrontTemplateTheme(from, current.start).tokens : fromTheme?.tokens;
  const { tokens } = current;
  if (!brought) return current;
  return { ...current, tokens: {
    ...tokens,
    colorScheme: tokens.colorScheme === brought.colorScheme ? "light" : tokens.colorScheme,
    colorSchemeToggle: tokens.colorSchemeToggle !== brought.colorSchemeToggle && tokens.colorSchemeToggle,
  } };
}

/**
 * Whether the merchant made nothing of the theme he is on: its look and its
 * homepage stand as that theme ships them (`fromTheme`: an app's). Going back
 * to it gives the same again, so a store does not remember such a design, and
 * keeps the one he did make there before.
 */
export function storefrontThemeAsShipped(current: StorefrontThemeDocument, fromTheme?: StorefrontAppTemplateTheme | null): boolean {
  const key = storefrontThemeTemplateKey(current);
  const builtIn = STOREFRONT_TEMPLATE_IDS.find((id) => id === key);
  const shipped = builtIn ? storefrontTemplateTheme(builtIn, current.start) : fromTheme ? applyStorefrontAppTemplate(DEFAULT_STOREFRONT_THEME, key, fromTheme) : null;
  if (!shipped || storefrontHomeIsOwn(current.pages.home, shipped.pages.home)) return false;
  // The header's tone may have followed the logo (`storefrontThemeWithLogoSeen`).
  const [mine, theirs] = [current, shipped].map((theme) => {
    const { tokens, blocks, pages } = storefrontThemeLook(theme);
    const { compiled: _compiled, ...privatePages } = theme.privatePages;
    const layouts = Object.entries(theme.layouts ?? {}).filter(([, layout]) => layout.from !== undefined);
    return storefrontCanonicalJson({ tokens: { ...tokens, headerTone: null }, blocks, home: pages.home, privatePages, skins: theme.apps?.skins ?? {}, layouts });
  });
  return mine === theirs;
}

/**
 * The draft a switch to `choice` makes from `current`, and its plan. `home`
 * says what the homepage is (`StorefrontSwitchHome`; left out, or not to be
 * had: `storefrontSwitchHomes` decides). The remembered design for the chosen
 * template (`remembered`, what the store had there when it last left it)
 * comes back whole, with the store's content now (`storefrontThemeWithDesign`).
 * Otherwise the draft takes the template's look, with its homepage and the
 * merchant's content by type (`carryStorefrontHome`), one mapping for built-in
 * and app templates, or with his homepage as it stands (`withOwnHome`).
 * Choosing the template the store is on restyles it (in the start chosen): no
 * remembered design, and no section is hidden. `fromTheme` is the current
 * template's theme when it is an app's (null: no app offers it any more; a
 * built-in one is known): its homepage tells the sections the merchant never
 * changed apart, and its announcement and footer words, where they still
 * stand, are its own and stay with it, as light or dark does where the
 * merchant left it as that look brought it. `logo` is how the store's logo is
 * drawn, where the caller could read it: the header takes a tone the logo is
 * seen on (`storefrontThemeWithLogoSeen`).
 */
export function switchStorefrontTemplate(
  current: StorefrontThemeDocument,
  choice: StorefrontTemplateChoice,
  options: { home?: StorefrontSwitchHome | undefined; remembered?: StorefrontThemeDocument | null; fromTheme?: LeftTheme | null; logo?: StorefrontLogoDrawing | null } = {},
): { theme: StorefrontThemeDocument; plan: StorefrontTemplateSwitchPlan } {
  const [from, to] = [storefrontThemeTemplateKey(current), choice.key];
  const source = storefrontThemeWithoutTemplateWords(withChosenScheme(current, options.fromTheme), options.fromTheme?.blocks);
  const fromHome = options.fromTheme === undefined ? undefined : options.fromTheme?.sections ?? null;
  const offered = storefrontSwitchHomes(current, { key: to, start: choice.kind === "core" ? choice.start : undefined }, { remembered: options.remembered, fromHome });
  const home = options.home && (options.home !== "remembered" || offered.homes.includes("remembered")) ? options.home : offered.home;
  const seen = (theme: StorefrontThemeDocument) => storefrontThemeWithLogoSeen(theme, options.logo);
  if (home === "remembered") {
    return {
      theme: seen(storefrontThemeWithDesign(options.remembered!, source, choice.kind === "app" ? choice.theme.blocks : undefined)),
      plan: { from, to, home, moved: [], kept: [], left: current.pages.home.map((section) => section.id) },
    };
  }
  const result = choice.kind === "core"
    ? storefrontThemeWithContentCarry(storefrontTemplateTheme(choice.key, choice.start), source, fromHome)
    : applyStorefrontAppTemplateCarry(source, choice.key, choice.theme, fromHome);
  const look = choice.kind === "app" && choice.release !== undefined ? { ...result.theme, apps: { ...result.theme.apps, templateRelease: choice.release } } : result.theme;
  if (home === "keep") return { theme: seen(withOwnHome(current, look, choice, fromHome)), plan: { from, to, home, moved: [], kept: [], left: [] } };
  const carry = result.carry ?? { moved: [], kept: [], left: [] };
  return { theme: seen(look), plan: { from, to, home, moved: carry.moved, kept: carry.kept, left: carry.left } };
}

/**
 * The `look` with the merchant's homepage as it stands: every section in its
 * place with its content, shown or hidden as he had it, and what `/` opens on.
 * The first banner stands as the look's own does. A design of the app theme he
 * leaves goes from his sections, so the new theme draws them; one that holds
 * words of his stays, for they would be lost with it.
 */
function withOwnHome(current: StorefrontThemeDocument, look: StorefrontThemeDocument, choice: StorefrontTemplateChoice, fromHome?: readonly StorefrontSection[] | null): StorefrontThemeDocument {
  const own = choice.kind === "core" ? storefrontTemplateTheme(choice.key, choice.start).pages.home : choice.theme.sections ?? [];
  const shape = own.find((section) => section.type === "hero")?.settings;
  const first = current.pages.home.findIndex((section) => section.type === "hero");
  const appOf = (key: string) => parsePluginSurfaceKey(key)?.pluginId ?? null;
  const left = appOf(storefrontThemeTemplateKey(current)) === appOf(choice.key) ? null : appOf(storefrontThemeTemplateKey(current));
  const themeWords = new Set((fromHome ?? []).flatMap((section) => (section.type === "app" ? [] : storefrontPartWords(section.skin?.values))));
  const home = current.pages.home.map((section, at): StorefrontSection => {
    const next = at === first && section.type === "hero" && shape ? { ...section, settings: { ...shape, slides: section.settings.slides } } : section;
    if (next.type === "app" || !next.skin || !left || appOf(next.skin.app) !== left || storefrontPartWords(next.skin.values).some((text) => !themeWords.has(text))) return next;
    const { skin: _left, ...rest } = next;
    return rest as StorefrontSection;
  });
  return { ...look, ...(current.translations ? { translations: current.translations } : {}), pages: { ...look.pages, home, homeMode: current.pages.homeMode } };
}

/**
 * The draft in another look with its homepage as it stands, for a merchant who
 * tries looks on his own shop in the editor.
 */
export function storefrontThemeInLook(
  current: StorefrontThemeDocument,
  choice: StorefrontTemplateChoice,
  options: Pick<NonNullable<Parameters<typeof switchStorefrontTemplate>[2]>, "fromTheme" | "logo"> = {},
): StorefrontThemeDocument {
  return switchStorefrontTemplate(current, choice, { ...options, home: "keep" }).theme;
}

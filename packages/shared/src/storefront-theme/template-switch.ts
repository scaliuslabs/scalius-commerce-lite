// Switching the store's theme (a built-in template or an app's) without
// losing the merchant's work. The server applies a switch (it keeps the draft
// it replaces as a restore point and the theme it leaves as that theme's
// remembered design); the template library shows the same plan before the
// merchant confirms. Contract: ../storefront-theme.md, "Switching themes".
import { applyStorefrontAppTemplateCarry, type StorefrontAppTemplateTheme } from "./app-templates";
import {
  storefrontThemeTemplateKey,
  storefrontThemeWithContentCarry,
  storefrontThemeWithDesign,
  storefrontThemeWithoutTemplateWords,
  type StorefrontHomeCarry,
} from "./content";
import type { StorefrontThemeDocument } from "./document";
import { storefrontThemeWithLogoSeen, type StorefrontLogoDrawing } from "./logo-on-header";
import { STOREFRONT_TEMPLATE_IDS, type StorefrontStartId, type StorefrontTemplateId } from "./starts";
import { storefrontTemplateTheme } from "./templates";
import type { StorefrontThemeTokens } from "./tokens";

/** The template a switch goes to: a built-in one (in `start`, else as it is), or an app's (its theme read against this store). */
export type StorefrontTemplateChoice =
  | { kind: "core"; key: StorefrontTemplateId; start?: StorefrontStartId | undefined }
  | { kind: "app"; key: string; theme: StorefrontAppTemplateTheme };

/** What a switch does to the homepage, by section id. */
export interface StorefrontTemplateSwitchPlan {
  /** The template the store leaves and the one it goes to. */
  from: string;
  to: string;
  /** The design the store last had on `to` comes back, whole. */
  restored: boolean;
  /** The merchant's sections whose content a section of the new homepage takes. */
  moved: StorefrontHomeCarry["moved"];
  /** The merchant's sections kept on the new homepage, hidden (ids there). */
  kept: string[];
  /** The merchant's sections that leave the homepage and stay with `from` (ids on the current homepage). */
  left: string[];
}

/** The plan of a switch that brings back `to`'s remembered design: the current homepage stays with the theme it is on. */
export function storefrontRestoredTemplatePlan(current: StorefrontThemeDocument, to: string): StorefrontTemplateSwitchPlan {
  return { from: storefrontThemeTemplateKey(current), to, restored: true, moved: [], kept: [], left: current.pages.home.map((section) => section.id) };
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
 * The draft a switch to `choice` makes from `current`, and its plan. With a
 * remembered design for the chosen template (`remembered`, what the store
 * had there when it last left it), that design comes back with the store's
 * content now (`storefrontThemeWithDesign`). Otherwise the template's look and
 * homepage take the merchant's content by type (`carryStorefrontHome`), one
 * mapping for built-in and app templates. Choosing the template the store is
 * on restyles it (in the start chosen): no remembered design, and no section is hidden.
 * `fromTheme` is the current template's theme when it is an app's (null: no
 * app offers it any more; a built-in one is known): its homepage tells the
 * sections the merchant never changed apart, and its announcement and footer
 * words, where they still stand, are its own and stay with it, as light or
 * dark does where the merchant left it as that look brought it. `logo` is how
 * the store's logo is drawn, where the caller could read it: the header takes
 * a tone the logo is seen on (`storefrontThemeWithLogoSeen`).
 */
export function switchStorefrontTemplate(
  current: StorefrontThemeDocument,
  choice: StorefrontTemplateChoice,
  options: { remembered?: StorefrontThemeDocument | null; fromTheme?: LeftTheme | null; logo?: StorefrontLogoDrawing | null } = {},
): { theme: StorefrontThemeDocument; plan: StorefrontTemplateSwitchPlan } {
  const from = storefrontThemeTemplateKey(current);
  const source = storefrontThemeWithoutTemplateWords(withChosenScheme(current, options.fromTheme), options.fromTheme?.blocks);
  // Another start than the one remembered is a choice of its own.
  const restarted = choice.kind === "core" && choice.start !== undefined && choice.start !== options.remembered?.start;
  if (options.remembered && !restarted && from !== choice.key) {
    return { theme: storefrontThemeWithLogoSeen(storefrontThemeWithDesign(options.remembered, source, choice.kind === "app" ? choice.theme.blocks : undefined), options.logo), plan: storefrontRestoredTemplatePlan(current, choice.key) };
  }
  const fromHome = options.fromTheme === undefined ? undefined : options.fromTheme?.sections ?? null;
  const result = choice.kind === "core"
    ? storefrontThemeWithContentCarry(storefrontTemplateTheme(choice.key, choice.start), source, fromHome)
    : applyStorefrontAppTemplateCarry(source, choice.key, choice.theme, fromHome);
  const carry = result.carry ?? { moved: [], kept: [], left: [] };
  return {
    theme: storefrontThemeWithLogoSeen(result.theme, options.logo),
    plan: { from, to: choice.key, restored: false, moved: carry.moved, kept: carry.kept, left: carry.left },
  };
}

/**
 * The draft in another look with its homepage as it stands, for a merchant who
 * tries looks on his own shop: colours, letters, cards and pages are the
 * look's (`switchStorefrontTemplate`), every section of the homepage stays in
 * its place with its content, and its first banner stands as the look's does.
 */
export function storefrontThemeInLook(
  current: StorefrontThemeDocument,
  choice: StorefrontTemplateChoice,
  options: Pick<NonNullable<Parameters<typeof switchStorefrontTemplate>[2]>, "fromTheme" | "logo"> = {},
): StorefrontThemeDocument {
  const { theme } = switchStorefrontTemplate(current, choice, options);
  const own = choice.kind === "core" ? storefrontTemplateTheme(choice.key, choice.start).pages.home : choice.theme.sections ?? [];
  const shape = own.find((section) => section.type === "hero")?.settings;
  const first = current.pages.home.findIndex((section) => section.type === "hero");
  const home = current.pages.home.map((section, at) => (at === first && section.type === "hero" && shape
    ? { ...section, settings: { ...shape, slides: section.settings.slides } } : section));
  return { ...theme, ...(current.translations ? { translations: current.translations } : {}), pages: { ...theme.pages, home, homeMode: current.pages.homeMode } };
}

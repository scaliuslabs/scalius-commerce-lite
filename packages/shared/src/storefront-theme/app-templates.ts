// Templates installed apps offer (`storefront.templates` of a manifest): a
// ready-made look the template library applies in one step, like a built-in
// template. A template may set the tokens, any blocks, the units app skins draw
// and the homepage sections; the merchant's brand, landing pages, page
// templates and other content stay. A declaration states the one document
// version it is written for (`themeVersion`, required); the API runs it through the stored documents'
// upgrade chain and lists only what then parses against the live schema,
// reporting the rest on the app's page. A block a template names may leave
// required nested fields out: they take the default theme's, and the block is
// then validated as any other; an optional field it leaves out stays out (the
// style's own value). A template is checked applied to the default theme by
// the store's one save checker (save.ts), so an install, the library, an
// apply and `scalius-plugin validate` refuse the same templates for the same
// reasons; the applied document is checked whole again when it is saved, so
// an app can never write a theme the storefront cannot draw.

import { z } from "zod";
import { parsePluginSurfaceKey } from "../plugins/storefront";
import { storefrontSkinRefSchema, storefrontThemeAppsSchema } from "./apps";
import { storefrontThemeBlocksSchema, type StorefrontThemeBlocks } from "./blocks";
import { storefrontPageBlockSchema, storefrontPostBlockSchema } from "./content-blocks";
import { storefrontLayoutIdSchema } from "./layout-ids";
import {
  STOREFRONT_LAYOUT_KINDS,
  STOREFRONT_LAYOUT_NAME_MAX,
  STOREFRONT_LAYOUT_PURPOSE_MAX,
  STOREFRONT_THEME_LAYOUTS_PER_KIND,
  completeStorefrontLayout,
  type StorefrontLayout,
  type StorefrontLayoutDeclaration,
} from "./layout-shape";
import { storefrontPrivatePagesDefault, storefrontPrivatePagesTemplateSchema, type StorefrontPrivatePages } from "./private-schema";
import { checkStorefrontThemeSave, storefrontThemeSaveReason, type StorefrontThemeSaveIssue } from "./save";
import { STOREFRONT_MAX_SECTIONS, storefrontSectionListSchema, type StorefrontProductSource, type StorefrontSection } from "./sections";
import { storefrontDarkColorsMissing, storefrontThemeShowsDarkColors, storefrontThemeTokensSchema, storefrontTokensKeepingColorScheme } from "./tokens";
import { storefrontThemeWithReadableDarkColors, type StorefrontThemeDocument } from "./document";
import { StorefrontThemeUpgradeError, upgradeStorefrontThemeDocument } from "./upgrade";
import { DEFAULT_STOREFRONT_THEME } from "./templates";
import { storefrontCanonicalJson, storefrontFingerprint } from "./fingerprint";
import { carryStorefrontHome, storefrontBlocksWithTemplate, storefrontHomeModeAfterSwitch, storefrontLayoutsAfterTheme, storefrontTemplateHome, storefrontThemeTemplateKey, type StorefrontHomeCarry } from "./content";
import type { StorefrontThemeSkins } from "./apps";
import {
  resolveStorefrontHandles,
  storefrontHandlePlaceholder,
  type StorefrontHandleLookup,
  type StorefrontHandleRef,
} from "./handles";
import { STOREFRONT_WORD_KEYS, storefrontThemeTranslationsSchema, withStorefrontPartTranslations, type STOREFRONT_BLOCK_TEXT, type STOREFRONT_SECTION_TEXT } from "./text";
import { textByLanguage, wordsIn, type AppSentence, type AppWords } from "../plugins/reader-text";
import { LANGUAGE_TAG, appWordsSchema } from "../plugins/reader-text-schema";
import { isRecord } from "../record";
import { nameKnownKeys } from "../plugins/unknown-keys";
import { STOREFRONT_THEME_DOCUMENT_VERSION } from "./version";

/** One layout as an app's theme states it (`StorefrontLayoutDeclaration`). */
const layoutBase = {
  name: appWordsSchema(STOREFRONT_LAYOUT_NAME_MAX),
  for: appWordsSchema(STOREFRONT_LAYOUT_PURPOSE_MAX).optional(),
  sections: storefrontSectionListSchema.optional(),
  main: z.number().int().min(0).max(STOREFRONT_MAX_SECTIONS).optional(),
};
const blockShape = storefrontThemeBlocksSchema.shape;
const storefrontTemplateLayoutsSchema = z.record(storefrontLayoutIdSchema, z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("product"), ...layoutBase, product: blockShape.product.partial().optional(), skin: storefrontSkinRefSchema.nullable().optional() }).strict(),
  z.object({ kind: z.literal("collection"), ...layoutBase, listing: blockShape.listing.partial().optional(), skin: storefrontSkinRefSchema.nullable().optional() }).strict(),
  z.object({ kind: z.literal("page"), ...layoutBase, page: storefrontPageBlockSchema.partial().optional() }).strict(),
  z.object({ kind: z.literal("post"), ...layoutBase, post: storefrontPostBlockSchema.partial().optional() }).strict(),
])).superRefine((layouts, context) => {
  for (const kind of STOREFRONT_LAYOUT_KINDS) {
    const ids = Object.entries(layouts).filter(([, layout]) => layout.kind === kind).map(([id]) => id);
    if (ids.length > STOREFRONT_THEME_LAYOUTS_PER_KIND) context.addIssue({ code: "custom", path: [ids[STOREFRONT_THEME_LAYOUTS_PER_KIND]!], message: `Bring at most ${STOREFRONT_THEME_LAYOUTS_PER_KIND} layouts for one kind of page.` });
  }
  for (const [id, layout] of Object.entries(layouts)) {
    if ((layout.main ?? 0) > (layout.sections?.length ?? 0)) context.addIssue({ code: "custom", path: [id, "main"], message: "The fixed part sits between the layout's sections." });
  }
});

export const storefrontAppTemplateThemeSchema = z.object({
  tokens: storefrontThemeTokensSchema.optional(),
  // A block left out stays the store's: the two with a default of their own are named without it.
  blocks: storefrontThemeBlocksSchema.extend({ page: storefrontPageBlockSchema, post: storefrontPostBlockSchema }).partial().optional(),
  apps: storefrontThemeAppsSchema.omit({ template: true, templateRelease: true, templateSkins: true }).optional(),
  /** The homepage sections. */
  sections: storefrontSectionListSchema.optional(),
  /**
   * Layouts for single products, listings, pages and posts, beside the
   * default each kind has (its block above). Each states what it changes of
   * that default; the store completes it when it reads the declaration.
   */
  layouts: storefrontTemplateLayoutsSchema.optional(),
  /**
   * The cart page and drawer: an arrangement per page, typed tokens, words
   * and icons (never markup or CSS); applied, it replaces the merchant's whole
   * object.
   */
  privatePages: storefrontPrivatePagesTemplateSchema.optional(),
  /**
   * The template's words in the store's other languages, keyed by the words
   * above: the store writes them when it reads a declaration whose words
   * come in several (`{ en, bn }`).
   */
  translations: storefrontThemeTranslationsSchema.optional(),
}).strict().superRefine((value, context) => {
  // As every theme: dark colours whenever its scheme or switch can show them, so an applied template always saves.
  if (value.tokens && storefrontDarkColorsMissing(value.tokens)) {
    context.addIssue({ code: "custom", path: ["tokens", "darkColors"], message: "A dark or device colour scheme, or the buyer's switch, needs the dark colours." });
  }
});
export type StorefrontAppTemplateTheme = z.infer<typeof storefrontAppTemplateThemeSchema>;

type RequiredKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? never : K }[keyof T];
/** True for a list and for an object that needs one, which `fillRequiredBlockFields` never fills. */
type NeedsList<T> = T extends readonly unknown[] ? true : T extends object ? true extends { [K in RequiredKeys<T>]: NeedsList<T[K]> }[RequiredKeys<T>] ? true : false : false;
/**
 * TypeScript passes over an object whose keys are all optional when a value
 * has none of them; with this it is an object like any other, so a block
 * that does not exist is refused at its name.
 */
type Checked = { readonly [key: symbol]: never };

/** A block as a template writes it: what it leaves out is the default theme's, except a list, which it states itself. */
type Fillable<T> = T extends readonly unknown[] ? T
  : T extends object
    ? Checked & { [K in RequiredKeys<T> as true extends NeedsList<T[K]> ? K : never]: Fillable<T[K]> } & { [K in keyof T as true extends (K extends RequiredKeys<T> ? NeedsList<T[K]> : false) ? never : K]?: Fillable<T[K]> }
    : T;
/** A section as an app writes it: a product source may name a category or collection by its handle. */
type ByHandle<T> = T extends StorefrontProductSource ? T | { kind: "category" | "collection"; handle: string }
  : T extends object ? { [K in keyof T]: ByHandle<T[K]> } : T;

type LastKey<Path> = Path extends `${string}.${infer Rest}` ? LastKey<Rest> : Path;
/** The keys that hold a section's or a bar's words (text.ts). */
type WordKey = LastKey<(typeof STOREFRONT_SECTION_TEXT)[keyof typeof STOREFRONT_SECTION_TEXT][number] | (typeof STOREFRONT_BLOCK_TEXT)[keyof typeof STOREFRONT_BLOCK_TEXT][number]>;
/** An app part's own values: any text may be words by language. */
type WithSentences<T> = T extends string ? T | AppSentence : T extends object ? { [K in keyof T]: WithSentences<T[K]> } : T;
/** Theme values as an app writes them: each word in English, or by language (`{ en, bn }`). */
type WithWords<T> = T extends object
  ? { [K in keyof T]: K extends "values" ? WithSentences<T[K]> : K extends WordKey ? (string extends T[K] ? T[K] | AppSentence : WithWords<T[K]>) : WithWords<T[K]> }
  : T;

/** Sections as an app writes them in a template or a page preset. */
export type StorefrontAppSectionsDeclaration = Array<ByHandle<WithWords<StorefrontSection>>>;
/** A layout as an app writes it: its sections as a template's own. */
type WithSections<T> = T extends object ? Omit<T, "sections"> & { sections?: StorefrontAppSectionsDeclaration } : T;
/** A template's `theme` as an app writes it, at this build's document version (docs/theme-template.md lists every key). */
export type StorefrontAppTemplateDeclaration = Omit<z.input<typeof storefrontAppTemplateThemeSchema>, "apps" | "blocks" | "sections" | "layouts" | "translations"> & Checked & {
  apps?: WithWords<z.input<typeof storefrontAppTemplateThemeSchema>["apps"]>;
  blocks?: Checked & { [Slot in keyof StorefrontThemeBlocks]?: Fillable<WithWords<StorefrontThemeBlocks[Slot]>> };
  sections?: StorefrontAppSectionsDeclaration;
  layouts?: { [id: string]: WithSections<StorefrontLayoutDeclaration> };
};

/**
 * A declaration read at this store's version: its value, or why it does not
 * fit: the first reason (`problem`) and every refused value (`issues`, paths
 * in the declaration: `theme.tokens.colors.destructive`, `sections.0.settings`).
 */
export type StorefrontAppThemeRead<Value> = { ok: true; value: Value } | { ok: false; problem: string; issues: StorefrontThemeSaveIssue[] };

function issueText(error: z.ZodError): string {
  const issue = error.issues[0];
  return `${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"}`;
}

/** A declaration that does not fit: the first reason as text, and every issue at `prefix` + its path. */
function unfit(problem: string, issues: StorefrontThemeSaveIssue[] = []): { ok: false; problem: string; issues: StorefrontThemeSaveIssue[] } {
  return { ok: false, problem, issues: issues.length > 0 ? issues : [{ path: "", message: problem, reason: null }] };
}

function schemaUnfit(error: z.ZodError, prefix: string) {
  return unfit(issueText(error), error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].filter(Boolean).join("."),
    message: issue.message,
    reason: issue.code === "custom" ? storefrontThemeSaveReason(issue.params?.reason) : null,
  })));
}

/** A store's languages: the one its theme is written in, and those it translates into. */
export interface StorefrontLanguages {
  defaultLocale: string;
  locales: readonly string[];
}

/** Words by language (`{ en, bn }`): only language tags, English among them. */
function isSentence(value: Record<string, unknown>): value is AppSentence {
  return typeof value.en === "string" && Object.entries(value).every(([tag, text]) => LANGUAGE_TAG.test(tag) && typeof text === "string");
}

/**
 * A declaration's parts with each word in the store's default language, and
 * the theme translations its other languages make, keyed by those words.
 * `languages` null: English, and every language the declaration has (a check
 * without a store). Only where the store translates (`STOREFRONT_WORD_KEYS`, an app
 * part's `values`): elsewhere, a link say, words by language stay and the
 * schema refuses them. A private page's labels carry their languages themselves.
 */
function inStoreLanguages(declaration: unknown, languages: StorefrontLanguages | null): { value: unknown; translations: NonNullable<StorefrontThemeDocument["translations"]> } {
  const words: AppSentence[] = [];
  const defaultLocale = languages?.defaultLocale ?? "en";
  const read = (node: unknown, key: string, own: boolean): unknown => {
    if (Array.isArray(node)) return node.map((item) => read(item, key, own));
    if (!isRecord(node) || key === "privatePages") return node;
    if ((own || STOREFRONT_WORD_KEYS.has(key)) && isSentence(node)) {
      words.push(node);
      return wordsIn(node, defaultLocale);
    }
    return Object.fromEntries(Object.entries(node).map(([name, child]) => [name, read(child, name, own || name === "values")]));
  };
  const value = read(declaration, "", false);
  const locales = new Set(languages?.locales ?? words.flatMap((sentence) => Object.keys(sentence)));
  const translations = [...locales].flatMap((locale) => {
    const fields = Object.fromEntries(words.flatMap((sentence) => {
      const [source, text] = [wordsIn(sentence, defaultLocale), textByLanguage(locale, sentence)];
      return text === undefined || text === source ? [] : [[source, text]];
    }));
    return locale === defaultLocale || Object.keys(fields).length === 0 ? [] : [{ locale, marketId: null, fields }];
  });
  return { value, translations };
}

/** Parts of a document at `version`, upgraded to the current version (`pages.home` carries sections). */
function upgradeParts(parts: Record<string, unknown>, version: number): StorefrontAppThemeRead<Record<string, unknown>> {
  try {
    const { version: _version, ...upgraded } = upgradeStorefrontThemeDocument({ ...parts, version });
    return { ok: true, value: upgraded };
  } catch (error) {
    return unfit(error instanceof StorefrontThemeUpgradeError ? error.message : "It did not upgrade.");
  }
}

/** A template's declaration as one release ships it, in short: two releases that declare the same theme are one release to a store. */
export const storefrontTemplateReleaseOf = (declaration: { themeVersion: number; theme: unknown }): string =>
  storefrontFingerprint(storefrontCanonicalJson({ themeVersion: declaration.themeVersion, theme: declaration.theme ?? {} }));

/** A handle a declaration names that this store does not have, and the section left out for it (null: outside sections). */
export interface StorefrontUnresolvedHandle extends StorefrontHandleRef {
  sectionId: string | null;
}

/** A declaration read against a store: its value, and the sections left out for a handle the store does not have. */
export type StorefrontAppThemeResolvedRead<Value> =
  | { ok: true; value: Value; unresolved: StorefrontUnresolvedHandle[] }
  | { ok: false; problem: string; issues: StorefrontThemeSaveIssue[] };

const placeholderLookup: StorefrontHandleLookup = (ref) => storefrontHandlePlaceholder(ref);

/**
 * Sections with their handles resolved (`handles.ts`): a section naming a
 * handle the lookup does not know is left out and reported, so the rest of
 * the page still applies.
 */
function resolveSectionHandles(sections: unknown, lookup: StorefrontHandleLookup): { sections: unknown; unresolved: StorefrontUnresolvedHandle[] } {
  if (!Array.isArray(sections)) {
    const { value, unresolved } = resolveStorefrontHandles(sections, lookup);
    return { sections: value, unresolved: unresolved.map((ref) => ({ ...ref, sectionId: null })) };
  }
  const unresolved: StorefrontUnresolvedHandle[] = [];
  const kept: unknown[] = [];
  for (const section of sections) {
    const read = resolveStorefrontHandles(section, lookup);
    if (read.unresolved.length === 0) {
      kept.push(read.value);
      continue;
    }
    const sectionId = isRecord(section) && typeof section.id === "string" ? section.id : null;
    unresolved.push(...read.unresolved.map((ref) => ({ ...ref, sectionId })));
  }
  return { sections: kept, unresolved };
}

/** A template's layouts with their handles resolved: a section naming one the store lacks is left out of its layout, as on the homepage. */
function resolveLayoutHandles(layouts: unknown, lookup: StorefrontHandleLookup): { ok: true; value: unknown; unresolved: StorefrontUnresolvedHandle[] } | Extract<StorefrontAppThemeRead<never>, { ok: false }> {
  if (!isRecord(layouts)) return { ok: true, value: layouts, unresolved: [] };
  const unresolved: StorefrontUnresolvedHandle[] = [];
  const value: Record<string, unknown> = {};
  for (const [id, layout] of Object.entries(layouts)) {
    if (!isRecord(layout)) {
      value[id] = layout;
      continue;
    }
    const { sections, main, ...declared } = layout;
    const parts = resolveTemplateParts(declared, lookup);
    if (!parts.ok) return parts;
    if (sections === undefined) {
      value[id] = { ...parts.value, ...(main === undefined ? {} : { main }) };
      continue;
    }
    // Resolved in the two halves, so the fixed part keeps its place when a section goes.
    const at = Array.isArray(sections) && typeof main === "number" ? main : 0;
    const list = Array.isArray(sections) ? sections : [];
    const [before, after] = [resolveSectionHandles(list.slice(0, at), lookup), resolveSectionHandles(list.slice(at), lookup)];
    unresolved.push(...before.unresolved, ...after.unresolved);
    value[id] = {
      ...parts.value,
      sections: Array.isArray(sections) ? [...before.sections as unknown[], ...after.sections as unknown[]] : sections,
      ...(main === undefined ? {} : { main: Array.isArray(sections) && at <= list.length ? (before.sections as unknown[]).length : main }),
    };
  }
  return { ok: true, value, unresolved };
}

/** The handles outside the template's sections (blocks, skins): one the store lacks makes the template unusable. */
function resolveTemplateParts(parts: Record<string, unknown>, lookup: StorefrontHandleLookup): StorefrontAppThemeRead<Record<string, unknown>> {
  const { value, unresolved } = resolveStorefrontHandles(parts, lookup);
  const first = unresolved[0];
  return first ? unfit(`No ${first.kind} has the handle ${first.handle}.`) : { ok: true, value: value as Record<string, unknown> };
}

/** The value at `path` inside `root`; undefined where the path leaves the objects. */
function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  let value = root;
  for (const key of path) {
    if (!isRecord(value) && !Array.isArray(value)) return undefined;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value;
}

/** A list, or an object with a list anywhere inside it. */
function holdsList(value: unknown): boolean {
  return Array.isArray(value) || (isRecord(value) && Object.values(value).some(holdsList));
}

/**
 * Fills, in the template's blocks, each field the schema requires and the
 * template leaves out, from the default theme's block at the same place
 * (`issues` name them: a required field missing is an issue at its path).
 * Optional fields are never filled: absent means the style's own value. A
 * list is never filled or merged (a receipt's mandatory cards stay exactly
 * the template's, so dropping or repeating one is refused). A block naming
 * another `variant` than the default's takes nothing from it below that
 * variant (each variant has its own settings). An object the template leaves
 * out is filled only when no list sits anywhere inside it: one that holds a
 * list is refused, as the list alone would be. Returns whether it filled any.
 * `defaults` is the default theme's blocks (a test gives its own).
 */
export function fillRequiredBlockFields(
  candidate: Record<string, unknown>,
  issues: z.ZodError["issues"],
  defaults: Record<string, unknown> = DEFAULT_STOREFRONT_THEME.blocks as unknown as Record<string, unknown>,
): boolean {
  let filled = false;
  for (const issue of issues) {
    const [root, ...path] = issue.path;
    if (root !== "blocks" || path.length < 2) continue;
    const parent = valueAt(candidate.blocks, path.slice(0, -1));
    const key = path.at(-1)!;
    if (!isRecord(parent) || parent[key as string] !== undefined) continue;
    const fallback = valueAt(defaults, path);
    // A list is the template's whole say or nothing: never filled, never
    // merged into element by element (a receipt's mandatory cards, a
    // product's modules, an order of filters), so a list that drops or
    // repeats a member is refused as written.
    if (fallback === undefined || holdsList(fallback) || path.some((segment) => typeof segment === "number")) continue;
    // Never across a variant the template changed.
    const crossesVariant = path.slice(0, -1).some((_, depth) => {
      const declared = valueAt(candidate.blocks, path.slice(0, depth + 1));
      const standard = valueAt(defaults, path.slice(0, depth + 1));
      return isRecord(declared) && isRecord(standard) && "variant" in declared && declared.variant !== standard.variant;
    });
    if (crossesVariant) continue;
    parent[key as string] = structuredClone(fallback);
    filled = true;
  }
  return filled;
}

/**
 * Where a refused value of the applied document sits in the template: the
 * template's own part, or the default theme's part it keeps (a template
 * that sets blocks but no tokens is checked against the default colours).
 */
function templatePath(path: string, template: StorefrontAppTemplateTheme): string {
  const [root, slot] = path.split(".");
  if (root === "pages" && slot === "home") return `theme.sections${path.slice("pages.home".length)}`;
  // Dark colours are the template's only when it shows them; otherwise the default theme's stay.
  const owns = root === "blocks" ? template.blocks?.[slot as keyof NonNullable<StorefrontAppTemplateTheme["blocks"]>] !== undefined
    : root === "tokens" && slot === "darkColors" ? template.tokens !== undefined && storefrontThemeShowsDarkColors(template.tokens)
      : root === "tokens" || root === "privatePages" || root === "apps" ? template[root] !== undefined
        : false;
  return owns ? `theme.${path}` : `theme (the default theme's ${path || "document"}, which this template keeps)`;
}

/**
 * The template applied to the default theme, as the template library applies
 * it, through the store's one save checker (`checkStorefrontThemeSave`):
 * palette contrast per colour set the template shows (its dark colours as
 * written, never the remade ones), the muted and error colours,
 * translations, private pages (arrangements, tokens against the applied
 * palettes, words, icons from the template's own app) and size. So a template
 * an app ships, an install lists and `scalius-plugin validate` passes saves
 * when a merchant applies it to the default look. It is applied under its
 * real key (`<app id>/<template id>`), so its files are its own app's and an
 * icon naming any other app is refused here, as at the merchant's save.
 */
function templateSaveIssues(template: StorefrontAppTemplateTheme, key: string): StorefrontThemeSaveIssue[] {
  // The verdict depends only on the key and the template, so an isolate checks each once:
  // the editor, the app page, the library and an apply read the same templates again and again.
  const json = JSON.stringify(template);
  const cacheKey = `${key}|${json.length}|${storefrontFingerprint(json)}`;
  const known = TEMPLATE_VERDICTS.get(cacheKey);
  if (known) return known;
  const issues = uncachedTemplateSaveIssues(template, key);
  if (TEMPLATE_VERDICTS.size >= TEMPLATE_VERDICTS_MAX) TEMPLATE_VERDICTS.delete(TEMPLATE_VERDICTS.keys().next().value!);
  TEMPLATE_VERDICTS.set(cacheKey, issues);
  return issues;
}

/** Templates' verdicts this isolate has reached, oldest first (bounded: five templates an app, a few apps a store). */
const TEMPLATE_VERDICTS = new Map<string, StorefrontThemeSaveIssue[]>();
const TEMPLATE_VERDICTS_MAX = 64;

function uncachedTemplateSaveIssues(template: StorefrontAppTemplateTheme, key: string): StorefrontThemeSaveIssue[] {
  const applied = applyStorefrontAppTemplate(DEFAULT_STOREFRONT_THEME, key, template);
  // Applying remakes dark colours a look leaves unreadable (the merchant's own,
  // kept across templates); a template's own palette is checked as it is written, every colour set it shows.
  const written = template.tokens ? { ...applied, tokens: storefrontTokensKeepingColorScheme(template.tokens, DEFAULT_STOREFRONT_THEME.tokens) } : applied;
  const checked = checkStorefrontThemeSave(written);
  return checked.ok ? [] : checked.refusal.issues.map((issue) => ({ ...issue, path: templatePath(issue.path, template) }));
}

function readTemplate(declaration: unknown, themeVersion: number, lookup: StorefrontHandleLookup, key: string, languages: StorefrontLanguages | null): StorefrontAppThemeResolvedRead<StorefrontAppTemplateTheme> {
  if (!isRecord(declaration)) return unfit("The template's theme is not an object.");
  const { value, translations } = inStoreLanguages(declaration, languages);
  const { sections: declared, layouts: declaredLayouts, ...declaredRest } = value as Record<string, unknown>;
  const rest = resolveTemplateParts(declaredRest, lookup);
  if (!rest.ok) return rest;
  const { sections, unresolved } = declared === undefined ? { sections: undefined, unresolved: [] } : resolveSectionHandles(declared, lookup);
  const layouts = resolveLayoutHandles(declaredLayouts, lookup);
  if (!layouts.ok) return layouts;
  const withLayouts = { ...rest.value, ...(layouts.value === undefined ? {} : { layouts: layouts.value }) };
  const upgraded = upgradeParts(sections === undefined ? withLayouts : { ...withLayouts, pages: { home: sections } }, themeVersion);
  if (!upgraded.ok) return upgraded;
  const { pages, ...parts } = upgraded.value;
  const home = isRecord(pages) ? pages.home : undefined;
  // A block may leave required fields out: each takes the default theme's, then the whole is checked again.
  const candidate: Record<string, unknown> = structuredClone(home === undefined ? parts : { ...parts, sections: home });
  let parsed = storefrontAppTemplateThemeSchema.safeParse(candidate, { error: nameKnownKeys });
  for (let round = 0; !parsed.success && round < 16 && fillRequiredBlockFields(candidate, parsed.error.issues); round += 1) {
    parsed = storefrontAppTemplateThemeSchema.safeParse(candidate, { error: nameKnownKeys });
  }
  if (!parsed.success) return schemaUnfit(parsed.error, "theme");
  const theme = translations.length > 0 ? { ...parsed.data, translations: withStorefrontPartTranslations(parsed.data.translations, translations)! } : parsed.data;
  const saved = templateSaveIssues(theme, key);
  if (saved.length > 0) return unfit(`${saved[0]!.path}: ${saved[0]!.message}`, saved);
  return { ok: true, value: theme, unresolved: [...unresolved, ...layouts.unresolved] };
}

/**
 * An app template's theme, written for document version `themeVersion`, at
 * this store's version: upgraded through the chain, then strictly parsed.
 * Handles (`handles.ts`) stand in for ids here, so the shape is checked
 * without a store; `resolveStorefrontAppTemplateTheme` reads it against one.
 */
export function checkStorefrontAppTemplateTheme(value: unknown, themeVersion: number, pluginId: string, templateId = "template"): StorefrontAppThemeRead<StorefrontAppTemplateTheme> {
  const read = readTemplate(value, themeVersion, placeholderLookup, `${pluginId}/${templateId}`, null);
  return read.ok ? { ok: true, value: read.value } : read;
}

/**
 * An app template's theme read against this store: every handle replaced by
 * the id it names; a homepage section naming a handle the store lacks is
 * left out and reported (`unresolved`). Its words come in the store's
 * default language, those of its other languages as the theme's translations.
 */
export function resolveStorefrontAppTemplateTheme(
  value: unknown,
  themeVersion: number,
  lookup: StorefrontHandleLookup,
  pluginId: string,
  templateId: string,
  languages: StorefrontLanguages,
): StorefrontAppThemeResolvedRead<StorefrontAppTemplateTheme> {
  return readTemplate(value, themeVersion, lookup, `${pluginId}/${templateId}`, languages);
}

/**
 * The product card fields a template's theme names (`blocks.card.fields`,
 * `<namespace>.<key>`), as declared: what to look up before
 * `withStorefrontCardFields`.
 */
export function storefrontAppTemplateCardFields(value: unknown): string[] {
  const blocks = isRecord(value) ? value.blocks : undefined;
  const card = isRecord(blocks) ? blocks.card : undefined;
  const fields = isRecord(card) ? card.fields : undefined;
  return Array.isArray(fields) ? fields.filter((field): field is string => typeof field === "string") : [];
}

/**
 * The template keeping only the card fields this store's product cards can
 * show (`shown`), and the ones left out. A custom field is the store's data,
 * not the app's: a card field the store has no storefront-visible product
 * field for is left out, as a section naming a missing handle is, so the rest
 * of the template applies.
 */
export function withStorefrontCardFields(
  template: StorefrontAppTemplateTheme,
  shown: (field: string) => boolean,
): { theme: StorefrontAppTemplateTheme; omitted: string[] } {
  const card = template.blocks?.card;
  const omitted = card?.fields?.filter((field) => !shown(field)) ?? [];
  if (!card?.fields || omitted.length === 0) return { theme: template, omitted };
  const fields = card.fields.filter(shown);
  return { theme: { ...template, blocks: { ...template.blocks, card: { ...card, fields } } }, omitted };
}

/** The template's theme at this store's version, or null when it does not fit. */
export function readStorefrontAppTemplateTheme(value: unknown, themeVersion: number, pluginId: string, templateId = "template"): StorefrontAppTemplateTheme | null {
  const read = checkStorefrontAppTemplateTheme(value, themeVersion, pluginId, templateId);
  return read.ok ? read.value : null;
}

type StorefrontTemplateSkins = NonNullable<NonNullable<StorefrontThemeDocument["apps"]>["templateSkins"]>;

/**
 * The document's `apps` after an app template: the template's unit skins,
 * and the merchant's own skins on the units it does not skin. A skin is the
 * merchant's own unless the template the store is on brought it: a built-in
 * template brings none, and an app template's are recorded when it is
 * applied (`templateSkins`, each unit's skin key), so a re-applied template
 * that dropped a skin drops it here too. A document applied before the
 * record existed counts every skin as its template's. The new template's
 * skins are recorded the same way.
 */
function appsAfterTemplate(document: StorefrontThemeDocument, key: string, template: StorefrontAppTemplateTheme): NonNullable<StorefrontThemeDocument["apps"]> {
  const current: StorefrontThemeSkins = document.apps?.skins ?? {};
  const brought: StorefrontTemplateSkins | null = storefrontTemplateHome(document) !== null
    ? {}
    : document.apps?.templateSkins ?? null;
  const own = brought === null
    ? {}
    : Object.fromEntries(Object.entries(current).filter(([unit, skin]) => skin && brought[unit as keyof StorefrontTemplateSkins] !== skin.app));
  const skins: StorefrontThemeSkins = { ...own, ...template.apps?.skins };
  const recorded = Object.fromEntries(Object.entries(template.apps?.skins ?? {}).flatMap(([unit, skin]) => skin ? [[unit, skin.app]] : [])) as StorefrontTemplateSkins;
  return {
    ...(template.apps ?? {}),
    ...(Object.keys(skins).length > 0 ? { skins } : {}),
    template: key,
    ...(Object.keys(recorded).length > 0 ? { templateSkins: recorded } : {}),
  };
}

/**
 * The document with an app template applied: its tokens replace the
 * document's, the blocks and unit skins it names replace those
 * (`appsAfterTemplate` says which of the merchant's skins stay), its
 * sections become the homepage's with the merchant's carried in
 * (`carryStorefrontHome`: content follows its type, a section no new one
 * takes stays hidden), the merchant's announcement and footer words stay
 * (`storefrontBlocksWithTemplate`), and the document records the template it came from
 * (`apps.template`). The merchant's colour scheme,
 * dark colours and switch stay unless the template shows dark colours of its
 * own (`storefrontTokensKeepingColorScheme`). `fromHome` is the homepage the
 * document's own template started with, when it is an app's.
 */
export function applyStorefrontAppTemplate(
  document: StorefrontThemeDocument,
  key: string,
  template: StorefrontAppTemplateTheme,
  fromHome?: readonly StorefrontSection[] | null,
): StorefrontThemeDocument {
  return applyStorefrontAppTemplateCarry(document, key, template, fromHome).theme;
}

/** `applyStorefrontAppTemplate` with what happened to the merchant's homepage sections (null: the template keeps the homepage). */
export function applyStorefrontAppTemplateCarry(
  document: StorefrontThemeDocument,
  key: string,
  template: StorefrontAppTemplateTheme,
  fromHome: readonly StorefrontSection[] | null = storefrontTemplateHome(document),
): { theme: StorefrontThemeDocument; carry: StorefrontHomeCarry | null } {
  const carry = template.sections
    ? carryStorefrontHome(template.sections, document.pages.home, { from: storefrontThemeTemplateKey(document), to: key, fromHome })
    : null;
  const { layouts: _layouts, ...current } = document;
  const applied = storefrontThemeWithReadableDarkColors({
      ...current,
      tokens: template.tokens ? storefrontTokensKeepingColorScheme(template.tokens, document.tokens) : document.tokens,
      blocks: storefrontBlocksWithTemplate(document.blocks, template.blocks),
      privatePages: privatePagesAfterTemplate(document.privatePages, key, template),
      apps: appsAfterTemplate(document, key, template),
      pages: {
        ...document.pages,
        // A template that brings a homepage opens on it.
        ...(carry ? { home: carry.home, homeMode: storefrontHomeModeAfterSwitch(document, key, { kind: "sections" }) } : {}),
      },
      ...(template.translations ? { translations: withStorefrontPartTranslations(document.translations, template.translations) } : {}),
  });
  const layouts = storefrontLayoutsAfterTheme(document, { from: storefrontThemeTemplateKey(document), to: key, brings: storefrontTemplateLayouts(applied, template) });
  return { carry, theme: layouts ? { ...applied, layouts } : applied };
}

/** A template's layouts made whole against the document it is applied to. */
export function storefrontTemplateLayouts(applied: StorefrontThemeDocument, template: Pick<StorefrontAppTemplateTheme, "layouts">): Record<string, StorefrontLayout> {
  return Object.fromEntries(Object.entries(template.layouts ?? {}).map(([id, declared]) => [id, completeStorefrontLayout(applied, declared as StorefrontLayoutDeclaration)]));
}

/**
 * The private pages after an app template: a template that sets them replaces
 * the merchant's whole object (over the defaults), so nothing of the previous
 * look stays; one that sets none keeps the merchant's, less any icon of
 * another app (a private page names only the theme's own files).
 */
function privatePagesAfterTemplate(current: StorefrontPrivatePages, key: string, template: StorefrontAppTemplateTheme): StorefrontPrivatePages {
  if (template.privatePages) return { ...storefrontPrivatePagesDefault(), ...template.privatePages } as StorefrontPrivatePages;
  const app = parsePluginSurfaceKey(key)?.pluginId ?? null;
  const icons = Object.fromEntries(Object.entries(current.icons).filter(([, ref]) => ref && ref.app === app));
  return { ...current, icons } as StorefrontPrivatePages;
}

/**
 * A page preset's sections (`storefront.pagePresets`), written for document
 * version `themeVersion`, at this store's version: what a new landing page
 * starts with.
 */
export function checkStorefrontPagePresetSections(value: unknown, themeVersion: number): StorefrontAppThemeRead<StorefrontSection[]> {
  const read = readPreset(value, themeVersion, placeholderLookup, null);
  return read.ok ? { ok: true, value: read.value } : read;
}

/** A page preset's sections read against this store, as `resolveStorefrontAppTemplateTheme` reads a template's; `translations`: what the new page adds to the theme's. */
export function resolveStorefrontPagePresetSections(
  value: unknown,
  themeVersion: number,
  lookup: StorefrontHandleLookup,
  languages: StorefrontLanguages,
): PresetRead {
  return readPreset(value, themeVersion, lookup, languages);
}

type PresetRead =
  | Extract<StorefrontAppThemeResolvedRead<StorefrontSection[]>, { ok: false }>
  | (Extract<StorefrontAppThemeResolvedRead<StorefrontSection[]>, { ok: true }> & { translations: NonNullable<StorefrontThemeDocument["translations"]> });

function readPreset(declaration: unknown, themeVersion: number, lookup: StorefrontHandleLookup, languages: StorefrontLanguages | null): PresetRead {
  const { value, translations } = inStoreLanguages(declaration, languages);
  const { sections, unresolved } = resolveSectionHandles(value, lookup);
  const upgraded = upgradeParts({ pages: { home: sections } }, themeVersion);
  if (!upgraded.ok) return upgraded;
  const pages = upgraded.value.pages;
  const parsed = storefrontSectionListSchema.safeParse(isRecord(pages) ? pages.home : undefined);
  if (!parsed.success) return schemaUnfit(parsed.error, "sections");
  return parsed.data.length > 0 ? { ok: true, value: parsed.data, unresolved, translations } : unfit("The preset has no sections.");
}

/** A page preset's sections at this store's version, or null when they do not fit. */
export function readStorefrontPagePresetSections(value: unknown, themeVersion: number): StorefrontSection[] | null {
  const read = checkStorefrontPagePresetSections(value, themeVersion);
  return read.ok ? read.value : null;
}

/** An app's theme declarations as its manifest has them (`storefront.templates`, `storefront.pagePresets`). */
export interface StorefrontAppThemeDeclarations {
  templates: ReadonlyArray<{ id: string; name: AppWords; themeVersion: number; theme: unknown }>;
  pagePresets: ReadonlyArray<{ id: string; name: AppWords; themeVersion: number; sections: unknown }>;
}

/** A template or page preset this store's theme cannot use, with the first reason. */
export interface StorefrontAppThemeProblem {
  kind: "template" | "page-preset";
  id: string;
  name: string;
  problem: string;
  /** Every refused value, its path in the declaration (`theme.…` for a template, `sections.…` for a preset). */
  issues: StorefrontThemeSaveIssue[];
}

/**
 * The app's templates and page presets that do not fit this store's theme
 * document after the upgrade chain: the template library leaves them out,
 * and the app's page reports them.
 */
export function storefrontAppThemeProblems(storefront: StorefrontAppThemeDeclarations, pluginId: string): StorefrontAppThemeProblem[] {
  const problems: StorefrontAppThemeProblem[] = [];
  for (const template of storefront.templates) {
    const read = checkStorefrontAppTemplateTheme(template.theme, template.themeVersion, pluginId, template.id);
    if (!read.ok) problems.push({ kind: "template", id: template.id, name: wordsIn(template.name), problem: read.problem, issues: read.issues });
  }
  for (const preset of storefront.pagePresets) {
    const read = checkStorefrontPagePresetSections(preset.sections, preset.themeVersion);
    if (!read.ok) problems.push({ kind: "page-preset", id: preset.id, name: wordsIn(preset.name), problem: read.problem, issues: read.issues });
  }
  return problems;
}

/** Every value of `stated` (a leaf, or a list as a whole) that is another one in `read`, with its path. */
function changedValues(stated: unknown, now: unknown, read: unknown, path: string): Array<{ path: string; from: unknown; to: unknown }> {
  if (isRecord(stated) && isRecord(now)) {
    return Object.keys(stated).flatMap((key) => (key in now ? changedValues(stated[key], now[key], isRecord(read) ? read[key] : undefined, `${path}.${key}`) : []));
  }
  return JSON.stringify(now) === JSON.stringify(read) ? [] : [{ path, from: now, to: read }];
}

/**
 * The app's templates and page presets that say they are older than they are:
 * written in today's values, while `themeVersion` names an earlier version.
 * Every store would bring them up to date and change what the author wrote
 * (Showroom said 18 and lost the shape of its cards, 31 December 2026). A theme
 * of an earlier version holds values of that version, which are not today's.
 * For the author's tools: a store reads such a theme as it says.
 */
export function storefrontAppThemesMisdated(storefront: StorefrontAppThemeDeclarations, pluginId: string): StorefrontAppThemeProblem[] {
  const told = (kind: StorefrontAppThemeProblem["kind"], entry: { id: string; name: Parameters<typeof wordsIn>[0]; themeVersion: number }, changed: ReturnType<typeof changedValues>): StorefrontAppThemeProblem[] => (changed.length === 0 ? [] : [{
    kind, id: entry.id, name: wordsIn(entry.name),
    problem: `It is written for theme version ${STOREFRONT_THEME_DOCUMENT_VERSION}, but its themeVersion says ${entry.themeVersion}.`,
    issues: changed.map(({ path, from, to }) => ({
      path, reason: null,
      message: `A store reads version ${entry.themeVersion} and makes ${JSON.stringify(to ?? null).slice(0, 80)} of ${JSON.stringify(from).slice(0, 80)}. State themeVersion: ${STOREFRONT_THEME_DOCUMENT_VERSION}, the version this is written for.`,
    })),
  }]);
  return [
    ...storefront.templates.filter(({ themeVersion }) => themeVersion < STOREFRONT_THEME_DOCUMENT_VERSION).flatMap((template) => {
      const [now, read] = [STOREFRONT_THEME_DOCUMENT_VERSION, template.themeVersion].map((version) => checkStorefrontAppTemplateTheme(template.theme, version, pluginId, template.id));
      const { tokens, blocks } = template.theme as { tokens?: unknown; blocks?: unknown };
      return now!.ok && read!.ok ? told("template", template, changedValues({ tokens, blocks }, { tokens: now!.value.tokens, blocks: now!.value.blocks }, { tokens: read!.value.tokens, blocks: read!.value.blocks }, "theme")) : [];
    }),
    ...storefront.pagePresets.filter(({ themeVersion }) => themeVersion < STOREFRONT_THEME_DOCUMENT_VERSION).flatMap((preset) => {
      const [now, read] = [STOREFRONT_THEME_DOCUMENT_VERSION, preset.themeVersion].map((version) => checkStorefrontPagePresetSections(preset.sections, version));
      return now!.ok && read!.ok ? told("page-preset", preset, now!.value.flatMap((section, at) => changedValues(section, section, read!.value[at], `sections.${at}`))) : [];
    }),
  ];
}

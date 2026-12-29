/**
 * Keeps the shown page in step with the working document without reloads or
 * waiting for autosave (research P11, P12), each change in the cheapest way
 * that is exact:
 *
 * - in the page, in the same frame: theme tokens as custom properties and
 *   attributes (in the colour set the Colours group edits: the canvas shows
 *   that set), a text setting's words, a section's own style, sections moved
 *   and hidden;
 * - one trip: the changed section drawn by the preview-only render route, and
 *   the exact paint (fonts, colours of every kind of section) by the paint
 *   route. Nothing waits before the first one; while one is on its way only
 *   the newest state waits behind it (use-preview.ts `send`);
 * - the page drawn anew behind the shown one, once the change is saved: what
 *   sits outside sections and tokens (`redraws`).
 *
 * A page that comes up is brought here by its difference from the document
 * it shows: the draft it was drawn from, or what this editor last made of it.
 */
import { useEffect, useRef } from "react";
import {
  isStorefrontThemeHexColor,
  storefrontPaintAttributes,
  storefrontPaintVars,
  storefrontScopeRegions,
  storefrontSectionFrameCss,
  storefrontSectionStyleScheme,
  storefrontThemeShowsDarkColors,
  type ResolvedStorefrontThemeLayout,
  type StorefrontSection,
  type StorefrontThemeColorSet,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { canvasTextField } from "./canvas-text";
import type { AppSectionEntry } from "./section-names";
import { pageScope, pageSections, pageView, type EditorPage } from "./editor-pages";
import type { PreviewCommand, ShownPage } from "./use-preview";
import { sameFormValue } from "~/lib/form-values";

type Theme = StorefrontThemeDocument;

/** How long the page may report itself behind before it is drawn once from the latest document. */
export const PREVIEW_RECONCILE_DELAY_MS = 90;
/** Documents of pages the canvas may come back to. */
const SHOWN_DOCUMENTS_MAX = 12;

/** The string values that changed between two values (same shape), each with where it was. */
function changedTexts(before: unknown, after: unknown, limit = 12): Array<{ field: string; from: string; to: string }> {
  const found: Array<{ field: string; from: string; to: string }> = [];
  const walk = (left: unknown, right: unknown, field = "") => {
    if (found.length >= limit || left === right) return;
    if (typeof left === "string" && typeof right === "string") {
      found.push({ field, from: left, to: right });
      return;
    }
    if (left && right && typeof left === "object" && typeof right === "object" && !Array.isArray(left) && !Array.isArray(right)) {
      for (const key of Object.keys(right as object)) walk((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], field ? `${field}.${key}` : key);
    }
  };
  walk(before, after);
  return found;
}

/** Whether two lists show the same sections in the same order (ids, types, hidden). */
function sameShape(left: readonly StorefrontSection[], right: readonly StorefrontSection[]): boolean {
  return left.length === right.length && left.every((section, index) => {
    const other = right[index]!;
    return section.id === other.id && section.type === other.type && (section.hidden ?? false) === (other.hidden ?? false);
  });
}

/**
 * The document as the canvas shows it: the colour set the Colours group
 * edits stands as the scheme (light or dark), so the paint and the instant
 * tokens show that set whatever the store's scheme is.
 */
export function previewColorDocument(theme: Theme, set: StorefrontThemeColorSet): Theme {
  const dark = set === "darkColors" && storefrontThemeShowsDarkColors(theme.tokens) && theme.tokens.darkColors !== null;
  const colorScheme = dark ? "dark" : "light";
  if (theme.tokens.colorScheme === colorScheme) return theme;
  return { ...theme, tokens: { ...theme.tokens, colorScheme } };
}

/** What the canvas takes at once: the tokens of the set it shows, and the attributes its styles select on. */
function instantPaint(theme: Theme, layout: ResolvedStorefrontThemeLayout): { vars: Record<string, string>; attributes: Record<string, string> } | null {
  const colors = theme.tokens.colorScheme === "dark" ? theme.tokens.darkColors : theme.tokens.colors;
  if (!colors || !Object.values(colors).every((color) => isStorefrontThemeHexColor(color))) return null;
  const vars = storefrontPaintVars({ tokens: { ...theme.tokens, colors } }, layout);
  // The page's own photos choose an automatic shape, and the grid follows it: only the storefront knows them.
  if (theme.tokens.imageRatio === "auto") for (const name of ["theme-image-ratio", "theme-card-min-tablet", "theme-card-min-desktop", "grid-card-min-fluid"]) delete vars[name];
  return { vars, attributes: storefrontPaintAttributes(theme, layout) };
}

type Block = keyof Theme["blocks"];
/** Blocks only some pages draw; the others are on every page. */
const PAGE_BLOCKS: Partial<Record<Block, readonly EditorPage["kind"][]>> = {
  product: ["product"],
  listing: ["collection", "category", "search"],
  checkout: ["checkout"],
  receipt: ["receipt"],
  account: ["account"],
  page: ["page"],
  post: ["post"],
};

/**
 * Whether a change needs the page drawn anew from the saved draft, and how
 * far it reaches: what stands outside the page's sections and tokens (the
 * header and its menus, the footer, the announcement bar, the product page's
 * parts, listings, card facts, the logo, app designs, translations, the
 * shoppers' colour switch the header draws).
 */
function redraws(before: Theme, after: Theme, page: EditorPage): "no" | "page" | "everywhere" {
  const blocks = (Object.keys(after.blocks) as Block[]).filter((block) => !sameFormValue(before.blocks[block], after.blocks[block]));
  if (blocks.some((block) => !PAGE_BLOCKS[block])
    || before.tokens.colorSchemeToggle !== after.tokens.colorSchemeToggle
    || (["brand", "apps", "translations", "privatePages"] as const).some((part) => !sameFormValue(before[part], after[part]))) return "everywhere";
  return blocks.some((block) => PAGE_BLOCKS[block]!.includes(page.kind))
    || (page.kind === "home" && !sameFormValue(before.pages.homeMode, after.pages.homeMode)) ? "page" : "no";
}

/** What a section draws from: its settings, the style around them, the app's design that draws it and the store data in it. */
const drawingOf = ({ settings, style, bindings, ...rest }: StorefrontSection) => ({ settings, style, bindings, skin: "skin" in rest ? rest.skin : undefined });
const sameDrawing = (left: StorefrontSection, right: StorefrontSection) => sameFormValue(drawingOf(left), drawingOf(right));

/** A changed text's canvas field: the setting path, or an app section's setting key (`values.<key>`). */
function textFieldOf(section: StorefrontSection, path: string): string | null {
  if (section.type !== "app") return path;
  const key = path.startsWith("values.") ? path.slice("values.".length) : "";
  return key && !key.includes(".") ? key : null;
}

export function usePreviewSync({ send, reload, spoil, shown: target, working: document, sendable, savedTheme, draftAt, layout, page, presence, marks, appSections, onNeedSave, fieldsEnabled = false, resyncAt = 0, colorSet = "colors" }: {
  send: (command: PreviewCommand) => void;
  /** Draws the page anew behind the shown one; `everywhere`: the pages kept for later too. */
  reload: (everywhere: boolean) => void;
  /** An edit will not reach the shown page: it is drawn again before it comes back. */
  spoil: () => void;
  /**
   * The page on the canvas, once it is the editor's page and shows the draft.
   * Null while another one is still up, or a published version: neither may
   * receive the working document's edits.
   */
  shown: ShownPage | null;
  /** Optional capability from the active bridge; older previews use canonical renders only. */
  fieldsEnabled?: boolean;
  /** A stale response needs the latest complete document once, after edits settle. */
  resyncAt?: number;
  /** The whole working document; the page's own parts are compared as the page sees them (`pageView`). */
  working: Theme;
  /** What can be saved now: every part valid (the render and paint routes accept only that). */
  sendable: Theme | null;
  savedTheme: Theme;
  /** The draft a page was drawn from, by its revision, while the editor still has it. */
  draftAt: (revision: number) => Theme | undefined;
  /** What the working document renders in this store. */
  layout: ResolvedStorefrontThemeLayout;
  page: EditorPage;
  presence: string | null;
  /** The marks the shown page has (a moved or shown section already drawn needs no render). */
  marks: readonly string[];
  /** The active apps' sections: which of an app section's settings are its canvas text. */
  appSections?: ReadonlyMap<string, AppSectionEntry>;
  /** A change only a page drawn anew shows: save it now. */
  onNeedSave: () => void;
  /** The colour set the canvas shows (the one the Colours group edits). */
  colorSet?: StorefrontThemeColorSet;
}) {
  /** What each page alive shows now, by its frame. */
  const documents = useRef(new Map<number, Theme>());
  const revision = useRef(0);
  const reconciled = useRef(0);
  const reconcileTimer = useRef(0);
  /** A change waits for its save, then the page is drawn anew. */
  const redraw = useRef<"no" | "page" | "everywhere">("no");
  const latest = useRef({ sendable, page, presence, marks, target, colorSet });
  latest.current = { sendable, page, presence, marks, target, colorSet };
  /** What the paint route paints: the sendable document in the colour set the canvas shows. */
  const paintable = () => {
    const document = latest.current.sendable;
    return document ? previewColorDocument(document, latest.current.colorSet) : null;
  };
  const emit = (command: PreviewCommand) => {
    if (latest.current.target) send({ ...command, revision: Math.max(1, revision.current) });
  };

  const renderBody = (extra: Record<string, unknown>) => {
    const { sendable, page: current, presence: market } = latest.current;
    if (!sendable) return null;
    const document = pageView(sendable, current);
    const scope = pageScope(document, current);
    const sections = pageSections(document, current);
    if (!scope || !sections) return null;
    return { scope, sections, ...(market ? { presence: market } : {}), ...extra };
  };

  /** Draws one changed section, or leaves it for when its settings are valid. */
  const renderSection = (section: StorefrontSection) => {
    const document = latest.current.sendable && pageView(latest.current.sendable, latest.current.page);
    const valid = document && pageSections(document, latest.current.page)?.find((each) => each.id === section.id);
    if (!document || !valid || !sameDrawing(valid, section)) return;
    const scope = pageScope(document, latest.current.page);
    const region = scope && storefrontScopeRegions(document.pages, scope).find((each) => each.sections.some((item) => item.id === section.id));
    if (!region) return;
    const preceding = region.sections.slice(0, region.sections.findIndex((each) => each.id === section.id));
    const after = preceding.filter((each) => !each.hidden && latest.current.marks.includes(each.id)).at(-1)?.id ?? null;
    const body = renderBody({ only: section.id, region: region.region });
    if (body) emit({ type: "render", body, after });
  };

  /** The page drawn anew, once the draft it is drawn from holds the change. */
  const redrawWhenSaved = () => {
    const document = latest.current.sendable;
    if (redraw.current === "no" || !document || redraws(pageView(savedTheme, page), pageView(document, page), page) !== "no") return;
    const everywhere = redraw.current === "everywhere";
    redraw.current = "no";
    reload(everywhere);
  };

  useEffect(() => {
    // A page just drawn shows the draft it was drawn from; one that comes back shows what it did when it left.
    if (target?.fresh) documents.current.set(target.id, draftAt(target.shows.revision) ?? savedTheme);
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps -- once per page that comes up

  useEffect(() => {
    if (!target) return;
    const shownDocument = documents.current.get(target.id) ?? savedTheme;
    documents.current.delete(target.id);
    documents.current.set(target.id, document);
    for (const old of [...documents.current.keys()].slice(0, -SHOWN_DOCUMENTS_MAX)) documents.current.delete(old);
    if (shownDocument === document) return;
    const before = pageView(shownDocument, page);
    const working = pageView(document, page);
    revision.current += 1;

    // Theme tokens: at once in the page, then the storefront's exact paint (fonts, every section's colours).
    if (!sameFormValue(before.tokens, working.tokens)) {
      const paint = instantPaint(previewColorDocument(working, colorSet), layout);
      if (paint) emit({ type: "tokens", ...paint });
      if (sendable && sameFormValue(sendable.tokens, working.tokens)) emit({ type: "paint", theme: paintable()! });
    }

    // The page's sections: moved, hidden and styled at once, then drawn from the unsaved document.
    const was = pageSections(before, page) ?? [];
    const now = pageSections(working, page) ?? [];
    const scope = pageScope(working, page);
    const mainMoved = scope?.kind === "template" && pageScope(before, page)?.kind === "template"
      && (pageScope(before, page) as { main: number }).main !== scope.main;
    const shapeChanged = !sameShape(was, now) || mainMoved;
    const grouped = (section: StorefrontSection) => section.type === "banner" && section.settings.layout !== "full";
    const settingsChanged = now.filter((section) => {
      const old = was.find((each) => each.id === section.id);
      return !section.hidden && old && !sameDrawing(old, section);
    });
    // Grouped banners are one render unit. DOM moves cannot edit one sibling.
    const groupChanged = (shapeChanged && [...was, ...now].some(grouped))
      || settingsChanged.some((section) => grouped(section) || was.some((old) => old.id === section.id && grouped(old)));
    const drawn = new Set(latest.current.marks);
    // Hero placement follows category tiles. Other units keep their phone slot
    // through replacements without rereading unrelated sibling dependencies.
    const phoneOrdered = [...was, ...now].some((section) => !section.hidden && section.type === "hero" && section.settings.phonePlacement === "after-categories");
    const phonePlacementChanged = settingsChanged.some((section) => section.type === "hero" || section.type === "category_tiles");
    let regionsNeeded = groupChanged || mainMoved || (phoneOrdered && (shapeChanged || phonePlacementChanged));
    if (shapeChanged && scope && !groupChanged) {
      for (const region of storefrontScopeRegions({ ...working.pages }, scope)) {
        const order = region.sections.filter((section) => !section.hidden).map((section) => section.id);
        emit({ type: "arrange", region: region.region, order });
        if (!order.every((id) => drawn.has(id))) regionsNeeded = true;
      }
    }
    // Reorder and settings can change in the same history step: handle both.
    for (const section of settingsChanged) {
      const old = was.find((each) => each.id === section.id)!;
      if (fieldsEnabled) for (const text of changedTexts(old.settings, section.settings)) {
        const name = textFieldOf(section, text.field);
        const field = name === null ? null : canvasTextField(section, name, appSections);
        // Removing/defaulting text, paragraph bodies and unknown fields require the renderer.
        if (field?.patch && text.from.trim() && text.to.trim()) emit({ type: "text", id: section.id, field: field.field, value: text.to.trim() });
      }
      if (!grouped(section) && !sameFormValue(old.style, section.style)) {
        const style = section.style ?? {};
        emit({ type: "frame", id: section.id, scheme: storefrontSectionStyleScheme(style), hideOn: style.hideOn ?? null, css: storefrontSectionFrameCss(style) });
      }
      // Empty-to-visible has no reliable DOM anchor (several may appear together).
      // A canonical region render preserves page/before/after and document order.
      if (!drawn.has(section.id)) regionsNeeded = true;
    }
    if (regionsNeeded) {
      const body = renderBody({});
      if (body) emit({ type: "render", body, after: null });
    } else settingsChanged.forEach(renderSection);

    // Unmarked and shared parts: saved at once, then the page drawn anew, never word matching.
    const reach = redraws(before, working, page);
    if (reach !== "no") {
      if (redraw.current !== "everywhere") redraw.current = reach;
      onNeedSave();
      redrawWhenSaved();
    }
  }, [document, target]); // eslint-disable-line react-hooks/exhaustive-deps -- runs per edit and per page that comes up; the rest is read through refs

  // A discarded cross-kind response may contain an edit another unit did not.
  // Reconcile one latest snapshot; no stale-response loop between sibling units.
  useEffect(() => {
    if (!target || !sendable || resyncAt <= reconciled.current) return;
    window.clearTimeout(reconcileTimer.current);
    reconcileTimer.current = window.setTimeout(() => {
      reconcileTimer.current = 0;
      const body = renderBody({});
      const theme = paintable();
      if (!latest.current.target || !theme) return;
      reconciled.current = resyncAt;
      if (body) emit({ type: "render", body, after: null });
      emit({ type: "paint", theme });
    }, PREVIEW_RECONCILE_DELAY_MS);
  }, [resyncAt, sendable, target]); // eslint-disable-line react-hooks/exhaustive-deps -- latest snapshot at dispatch

  // The canvas shows the colour set the Colours group edits: painted again when it changes, and on a page that comes up.
  const paintedSet = useRef(colorSet);
  useEffect(() => {
    const document = paintable();
    if (!target || !document) return;
    const switched = paintedSet.current !== colorSet;
    paintedSet.current = colorSet;
    // A new page shows the draft as stored: paint only when the canvas shows another set.
    if (!switched && document === latest.current.sendable) return;
    revision.current += 1;
    const paint = instantPaint(document, layout);
    if (paint) emit({ type: "tokens", ...paint });
    emit({ type: "paint", theme: document });
  }, [colorSet, target]); // eslint-disable-line react-hooks/exhaustive-deps -- the latest document through refs

  // The saved draft caught up with a change only a page drawn anew shows.
  useEffect(() => {
    if (target) redrawWhenSaved();
  }, [savedTheme]); // eslint-disable-line react-hooks/exhaustive-deps -- once per save

  // Leaving a page with an edit still on its way: it does not come back as it is.
  useEffect(() => () => {
    if (reconcileTimer.current || redraw.current !== "no") spoil();
    window.clearTimeout(reconcileTimer.current);
    reconcileTimer.current = 0;
    redraw.current = "no";
  }, [page, presence, target === null]); // eslint-disable-line react-hooks/exhaustive-deps -- once per page left
}

/**
 * Two people's edits to one theme draft, combined: BASE is the draft this
 * editor last saved or read, THEIRS the one saved since, MINE the working
 * document. The parts are the ones the editor names: each section, each
 * page's order, each landing page's and each layout's own fields, each settings area (colours
 * with their dark colours, the header with its app skin) and each translated
 * text. A part one person changed takes that change; one both changed
 * differently is a clash the merchant settles, never a mix of the two.
 */
import {
  STOREFRONT_PAGE_TEMPLATES,
  THEME_CHANGE_AREAS,
  storefrontNextSectionId,
  themeSettings,
  type StorefrontLandingPage,
  type StorefrontSection as Section,
  type StorefrontThemeDocument as Theme,
  type ThemeChangeArea,
  type ThemeDocumentChange,
} from "@scalius/shared/storefront-theme";
import { sameFormValue } from "~/lib/form-values";
import type { MergeChoice } from "~/lib/three-way-merge";
import { canAddSectionType, fromPageItems, pageItems, type PageItem } from "./editor-state";

/** One part both people changed. */
export interface DraftClash {
  key: string;
  /** The part, named as the publish summary names a change to it. */
  change: ThemeDocumentChange;
  /** Each side's value; absent when that side removed it. */
  theirs?: unknown;
  mine?: unknown;
}

/**
 * The same value to the server, which stores text without the spaces around
 * it: a pause after a space saves "Hello " here and "Hello" there, and that
 * is nobody's change.
 */
const trimmed = (value: unknown): unknown => typeof value === "string" ? value.trim()
  : Array.isArray(value) ? value.map(trimmed)
    : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, trimmed(each)]))
      : value;
const same = (left: unknown, right: unknown) => sameFormValue(trimmed(left), trimmed(right));

type Pick = <Value>(key: string, change: ThemeDocumentChange, base: Value, theirs: Value, mine: Value) => Value;
type List = { sections: Section[]; main: number | null };

/** The place of a page's fixed part, in a list of section ids. */
const FIXED = "";
const idsOf = (list: List) => pageItems(list.sections, list.main).map((item) => (item.kind === "fixed" ? FIXED : item.section.id));

function mergeList(page: string, base: List, theirs: List, own: List, pick: Pick): List {
  const byId = (list: List) => new Map(list.sections.map((section) => [section.id, section]));
  const [before, saved] = [byId(base), byId(theirs)];
  // Both added a section and got the same free id: they are two sections, so mine takes the next one.
  const taken = [...theirs.sections, ...own.sections];
  const mine: List = {
    main: own.main,
    sections: own.sections.map((section) => {
      const other = saved.get(section.id);
      if (!other || before.has(section.id) || same(other, section) || !canAddSectionType(taken, section.type)) return section;
      const renamed = { ...section, id: storefrontNextSectionId(section.type, taken) } as Section;
      taken.push(renamed);
      return renamed;
    }),
  };
  const edited = byId(mine);
  const kept = new Map<string, PageItem>([[FIXED, { kind: "fixed" }]]);
  for (const id of new Set([...before.keys(), ...saved.keys(), ...edited.keys()])) {
    const [b, t, m] = [before.get(id), saved.get(id), edited.get(id)];
    const section = pick(`section/${page}/${id}`, { kind: "section-changed", page, sectionId: id, sectionType: (t ?? m ?? b)!.type }, b, t, m);
    if (section) kept.set(id, { kind: "section", section });
  }
  // The order is judged on what all three have; a section one side added goes after the one it was put after.
  const [baseIds, theirIds, myIds] = [idsOf(base), idsOf(theirs), idsOf(mine)];
  const shared = (ids: string[]) => ids.filter((id) => baseIds.includes(id) && theirIds.includes(id) && myIds.includes(id));
  const order = [...pick(`order/${page}`, { kind: "sections-reordered", page }, shared(baseIds), shared(theirIds), shared(myIds))];
  for (const ids of [theirIds, myIds]) {
    ids.forEach((id, index) => {
      if (order.includes(id)) return;
      const previous = ids.slice(0, index).reverse().find((each) => order.includes(each));
      order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
    });
  }
  return fromPageItems(order.flatMap((id) => kept.get(id) ?? []));
}

/** The settings of one area by path: they change together, so they are one part. */
function areaValues(theme: Theme, area: ThemeChangeArea): Record<string, unknown> {
  return Object.fromEntries(themeSettings(theme).filter((setting) => setting.area === area && setting.value !== undefined).map((setting) => [setting.path.join("/"), setting.value]));
}

function setAt(target: Record<string, unknown>, [key, ...rest]: readonly string[], value: unknown): void {
  if (rest.length === 0) {
    if (value === undefined) delete target[key!];
    else target[key!] = value;
    return;
  }
  if (target[key!] === undefined && value === undefined) return;
  target[key!] = { ...(target[key!] as Record<string, unknown> | undefined) };
  setAt(target[key!] as Record<string, unknown>, rest, value);
}

type Translations = NonNullable<Theme["translations"]>;
const rowKey = (row: Translations[number]) => JSON.stringify([row.locale, row.marketId]);

function mergeTranslations(base: Translations, theirs: Translations, mine: Translations, pick: Pick): Translations {
  const words = (rows: Translations) => new Map(rows.flatMap((row) => Object.entries(row.fields).map(([source, text]) => [JSON.stringify([rowKey(row), source]), text] as const)));
  const [before, saved, edited] = [words(base), words(theirs), words(mine)];
  return [...new Map([...theirs, ...mine].map((row) => [rowKey(row), row])).values()].flatMap((row) => {
    const sources = new Set([...theirs, ...mine].filter((each) => rowKey(each) === rowKey(row)).flatMap((each) => Object.keys(each.fields)));
    const fields = Object.fromEntries([...sources].flatMap((source) => {
      const key = JSON.stringify([rowKey(row), source]);
      const text = pick(`translation/${key}`, { kind: "settings-changed", area: "translations" }, before.get(key), saved.get(key), edited.get(key));
      return text === undefined ? [] : [[source, text]];
    }));
    return Object.keys(fields).length > 0 ? [{ ...row, fields }] : [];
  });
}

type Layouts = NonNullable<Theme["layouts"]>;

function mergeLayouts(base: Theme, theirs: Theme, mine: Theme, pick: Pick): Layouts {
  const merged: Layouts = {};
  const [before, saved, edited] = [base.layouts ?? {}, theirs.layouts ?? {}, mine.layouts ?? {}];
  for (const id of new Set([...Object.keys(before), ...Object.keys(saved), ...Object.keys(edited)])) {
    const page = `layout/${id}`;
    const [b, t, m] = [before[id], saved[id], edited[id]];
    if (b && t && m) {
      const own = ({ sections: _sections, main: _main, ...fields }: Layouts[string]) => fields;
      const { sections, main } = mergeList(page, b, t, m, pick);
      merged[id] = { ...pick(`page/${page}`, { kind: "page-changed", page }, own(b), own(t), own(m)), sections, main: main ?? 0 } as Layouts[string];
    } else {
      const next = pick(`page/${page}`, { kind: "page-changed", page }, b, t, m);
      if (next) merged[id] = next;
    }
  }
  return merged;
}

/**
 * The combined document, and the parts both changed. A clash without a choice
 * holds THEIRS, so a result with open clashes is for asking, never for saving.
 */
export function mergeThemeDrafts(base: Theme, theirs: Theme, mine: Theme, choices: Readonly<Record<string, MergeChoice>> = {}): { theme: Theme; clashes: DraftClash[] } {
  const clashes: DraftClash[] = [];
  const pick: Pick = (key, change, before, saved, edited) => {
    if (same(edited, before) || same(edited, saved)) return saved;
    if (same(saved, before)) return edited;
    clashes.push({ key, change, theirs: saved, mine: edited });
    return choices[key] === "mine" ? edited : saved;
  };

  const merged = { ...theirs } as Theme & Record<string, unknown>;
  for (const area of THEME_CHANGE_AREAS) {
    if (area === "translations") continue;
    const [before, saved, edited] = [areaValues(base, area), areaValues(theirs, area), areaValues(mine, area)];
    const values = pick(`area/${area}`, { kind: "settings-changed", area }, before, saved, edited);
    if (values === saved) continue;
    for (const path of new Set([...Object.keys(saved), ...Object.keys(values)])) setAt(merged, path.split("/"), values[path]);
  }
  // Which skins the applied template brought: what either side recorded, for the skins that stayed.
  const { templateSkins: _recorded, skins, ...apps } = merged.apps ?? {};
  const templateSkins = Object.fromEntries(Object.entries(skins ?? {}).flatMap(([unit, skin]) =>
    [theirs, mine].some((theme) => skin && theme.apps?.templateSkins?.[unit as keyof typeof skins] === skin.app) ? [[unit, skin!.app]] : []));
  const nextApps = {
    ...apps,
    ...(Object.keys(skins ?? {}).length > 0 ? { skins } : {}),
    ...(Object.keys(templateSkins).length > 0 ? { templateSkins } : {}),
  };
  if (Object.keys(nextApps).length > 0) merged.apps = nextApps;
  else delete merged.apps;

  const translations = mergeTranslations(base.translations ?? [], theirs.translations ?? [], mine.translations ?? [], pick);
  if (translations.length > 0) merged.translations = translations;
  else delete merged.translations;

  const home = (theme: Theme): List => ({ sections: theme.pages.home, main: null });
  const landing: Record<string, StorefrontLandingPage> = {};
  for (const slug of new Set([base, theirs, mine].flatMap((theme) => Object.keys(theme.pages.landing)))) {
    const page = `landing/${slug}`;
    const [b, t, m] = [base.pages.landing[slug], theirs.pages.landing[slug], mine.pages.landing[slug]];
    let next: StorefrontLandingPage | undefined;
    if (b && t && m) {
      const own = ({ sections: _sections, ...fields }: StorefrontLandingPage) => fields;
      const list = (value: StorefrontLandingPage): List => ({ sections: value.sections, main: null });
      next = { ...pick(`page/${page}`, { kind: "page-changed", page }, own(b), own(t), own(m)), sections: mergeList(page, list(b), list(t), list(m), pick).sections };
    } else next = pick(`page/${page}`, { kind: "page-changed", page }, b, t, m);
    if (next) landing[slug] = next;
  }
  const templates = Object.fromEntries(STOREFRONT_PAGE_TEMPLATES.map((kind) => {
    const { sections, main } = mergeList(`template/${kind}`, base.pages.templates[kind], theirs.pages.templates[kind], mine.pages.templates[kind], pick);
    return [kind, { sections, main: main ?? 0 }];
  })) as Theme["pages"]["templates"];
  const layouts = mergeLayouts(base, theirs, mine, pick);
  if (Object.keys(layouts).length > 0) merged.layouts = layouts;
  else delete merged.layouts;
  // What a removed layout's things use instead: both sides' words, theirs first where they differ.
  const removed = Object.fromEntries(Object.entries({ ...mine.removedLayouts, ...theirs.removedLayouts }).filter(([id]) => !layouts[id]));
  if (Object.keys(removed).length > 0) merged.removedLayouts = removed;
  else delete merged.removedLayouts;
  merged.pages = { ...merged.pages, home: mergeList("home", home(base), home(theirs), home(mine), pick).sections, landing, templates };
  return { theme: merged, clashes };
}

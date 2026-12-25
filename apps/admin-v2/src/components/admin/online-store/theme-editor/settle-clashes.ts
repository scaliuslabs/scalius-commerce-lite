/**
 * The parts two people both changed, as rows of the dashboard's one
 * side-by-side choice (lib/merge-choice.ts). Loaded when a merchant opens it.
 */
import { STOREFRONT_BLOCK_TEXT, STOREFRONT_LANDING_TEXT, STOREFRONT_SECTION_TEXT, type StorefrontSection, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { translate } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import { sameFormValue } from "~/lib/form-values";
import { requestMergeChoice } from "~/lib/merge-choice";
import type { DraftClash } from "./merge-drafts";
import { changeText } from "./ThemeHistory";

const TEXT_KEYS = new Set<string>([...Object.values(STOREFRONT_SECTION_TEXT).flat(), ...Object.values(STOREFRONT_BLOCK_TEXT).flat(), ...STOREFRONT_LANDING_TEXT]
  .map((path) => path.split(".").at(-1)!));

/** The words and colours of one side that the other side does not have there: what a person can tell the two apart by. */
function ownWords(value: unknown, other: unknown, key = ""): string[] {
  if (sameFormValue(value, other)) return [];
  if (typeof value === "string") return value.trim() && (TEXT_KEYS.has(key) || /^#[0-9a-f]{3,8}$/i.test(value)) ? [value.trim()] : [];
  if (typeof value !== "object" || value === null) return [];
  const theirs = (typeof other === "object" && other !== null ? other : {}) as Record<string, unknown>;
  return Object.entries(value).flatMap(([name, each]) => ownWords(each, theirs[name], name));
}

const t = (key: keyof (typeof themeEditorFull)["en"], params?: Record<string, string | number>) => translate(themeEditorFull, key, params);

export function settleClashes(clashes: readonly DraftClash[], documents: readonly StorefrontThemeDocument[], sectionName: (section: StorefrontSection) => string) {
  const label = changeText(t, (key) => translate(onlineStoreMessages, key), documents, sectionName);
  const sections = new Map(documents.flatMap((document) => [
    ...document.pages.home,
    ...Object.values(document.pages.landing).flatMap((page) => page.sections),
    ...Object.values(document.pages.templates).flatMap((page) => page.sections),
  ]).map((section) => [section.id, section]));
  const show = (clash: DraftClash, side: "theirs" | "mine") => {
    const [value, other] = side === "theirs" ? [clash.theirs, clash.mine] : [clash.mine, clash.theirs];
    if (value === undefined) return t("clashRemoved");
    if (clash.change.kind === "sections-reordered") {
      return (value as string[]).flatMap((id) => (sections.has(id) ? [sectionName(sections.get(id)!)] : [])).join(", ");
    }
    if (typeof value === "string") return value;
    return ownWords(value, other).slice(0, 4).join(" · ") || t("clashSettings");
  };
  return requestMergeChoice({
    rows: clashes.map((clash) => ({ key: clash.key, label: label(clash.change), theirs: show(clash, "theirs"), mine: show(clash, "mine") })),
  });
}

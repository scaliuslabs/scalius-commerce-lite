// What shoppers see of the live theme that is not the theme as published,
// each on one line with its fix: the stored theme does not read (shoppers
// see the default theme); a part the read left out (a link, a bottom bar tab,
// an unknown setting); private pages waiting for the store's compile after an
// update; and private pages the compile refused (`compiled.refused`: which
// pages, and why in the merchant's terms, never the check's own words).
// Nothing while the live theme draws as published.
import type { ReactNode } from "react";
import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import {
  privatePagesPending,
  privatePagesRefused,
  type PrivatePageKey,
  type PrivatePageRefusal,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { getLocale, useMessages } from "~/i18n";
import { formatList } from "@scalius/shared/locale-words";
import { themePrivateFallbackMessages } from "~/i18n/theme-private-fallback";
import { ThemeStrip } from "./theme-looks/ThemeLibrary";

type Why = "readability" | "prominence" | "style" | "layout" | "words" | "files" | "unavailable" | "size" | "unfinished" | "other";
type RepairPart = "tab" | "link" | "slide" | "layout" | "words" | "unknown";

/** Why a page was refused, in the merchant's terms: by where the refused value sits, then its reason. */
export function privateRefusalWhy(refusal: PrivatePageRefusal): Why {
  if (refusal.reason === "not_available") return "unavailable";
  if (refusal.reason === "too_large") return "size";
  if (refusal.reason === "compile_unfinished") return "unfinished";
  if (refusal.reason === "foreign_asset") return "files";
  const [, place] = refusal.path.split(".");
  if (place === "pages") return "layout";
  if (place === "labels") return "words";
  if (place === "tokens") return refusal.reason === "contrast" ? "readability" : refusal.reason === "prominence" ? "prominence" : "style";
  return "other";
}

/** What a read left out, in the merchant's terms. */
export function themeRepairPart(repair: { path: string; reason: string }): RepairPart {
  if (repair.reason.startsWith("tab_") || repair.path.includes(".tabs.")) return "tab";
  if (repair.reason === "invalid_link") return "link";
  if (repair.reason === "slide_products_over_limit") return "slide";
  if (repair.reason === "too_deep" || repair.path.startsWith("privatePages.pages")) return "layout";
  if (repair.reason.startsWith("label_")) return "words";
  return "unknown";
}

export interface LiveThemeHealth {
  theme: StorefrontThemeDocument;
  /** The stored live theme did not read, and why (`theme` is then the default shoppers see). */
  unreadable?: string | null;
  /** What the read of the stored live theme left out. */
  repairs?: ReadonlyArray<{ path: string; reason: string }>;
  /** Where it is put right: the way to the editor. */
  fix?: ReactNode;
}

export function PrivatePagesFallbackAlert({ theme, unreadable = null, repairs = [], fix }: LiveThemeHealth) {
  const t = useMessages(themePrivateFallbackMessages);
  const named = (pages: readonly PrivatePageKey[]) => formatList(pages.map((page) => t(`page_${page}`)), getLocale());
  if (unreadable) return <ThemeStrip id="unreadable" icon={CircleAlert} tone="critical">{t("unreadable")}</ThemeStrip>;
  const refused = (Object.entries(privatePagesRefused(theme.privatePages)) as Array<[PrivatePageKey, PrivatePageRefusal[]]>).map(([page, issues]) => ({ page, why: privateRefusalWhy(issues[0]!) }));
  const pending = privatePagesPending(theme.privatePages);
  const parts = [...new Set(repairs.map(themeRepairPart))];
  return (
    <>
      {parts.length > 0 ? <ThemeStrip id="repairs" icon={TriangleAlert} tone="warning" actions={fix}>{t("repairs", { parts: formatList(parts.map((part) => t(`repair_${part}`)), getLocale()) })}</ThemeStrip> : null}
      {pending.length > 0 ? <ThemeStrip id="pending" icon={Info}>{t("pending", { pages: named(pending) })}</ThemeStrip> : null}
      {/* One line a reason: pages refused for the same one share it. */}
      {[...new Set(refused.map(({ why }) => why))].map((why) => (
        <ThemeStrip key={why} id={`refused-${why}`} icon={TriangleAlert} tone="warning" actions={fix}>
          {t("refused", { pages: named(refused.filter((each) => each.why === why).map(({ page }) => page)), why: t(`why_${why}`) })}
        </ThemeStrip>
      ))}
    </>
  );
}

/** In the editor's page panel: the draft's page that its compile refused (a page a save keeps refused, with why). */
export function PrivatePageRefusalNote({ theme, page }: { theme: StorefrontThemeDocument; page: PrivatePageKey }) {
  const t = useMessages(themePrivateFallbackMessages);
  const first = privatePagesRefused(theme.privatePages)[page]?.[0];
  if (!first) return null;
  return (
    <Alert variant="warning" data-private-page-refused={page}>
      <TriangleAlert aria-hidden="true" />
      <AlertDescription>{t("draftRefused", { why: t(`why_${privateRefusalWhy(first)}`), message: first.message })}</AlertDescription>
    </Alert>
  );
}

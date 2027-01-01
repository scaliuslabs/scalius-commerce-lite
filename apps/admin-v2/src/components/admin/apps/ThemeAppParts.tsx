// What buyers miss of a theme while an app is off or gone, in a line or two:
// before the app is turned off or removed, on the themes page, and before a
// theme that names such parts goes live.
import { TriangleAlert } from "lucide-react";
import { formatList } from "@scalius/shared/locale-words";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { getLocale, useMessages } from "~/i18n";
import { themeAppPartsMessages } from "~/i18n/theme-app-parts";
import type { ThemePartsNotShown } from "./theme-parts-not-shown";

/** Most names one line holds; the rest are counted. */
const NAMES_LISTED = 4;

/** Names as one line reads them: 'Photo wall', 'Reviews' and 3 more. */
export function useNamesInLine(): (names: readonly string[], more?: number) => string {
  const t = useMessages(themeAppPartsMessages);
  return (names, more = 0) => {
    const quoted = names.map((name) => `'${name}'`);
    const rest = Math.max(0, quoted.length - NAMES_LISTED) + more;
    return rest === 0 ? formatList(quoted, getLocale()) : t("namesMore", { names: quoted.slice(0, NAMES_LISTED).join(", "), count: rest });
  };
}

/** Before an app stops: what of the live theme buyers lose with it. Nothing when it has no part in it. */
export function ThemeAppFallbackNotice({ name, usage }: {
  name: string;
  usage: { parts: ReadonlyArray<{ kind: string; type: string; name?: string }>; more: number } | undefined;
}) {
  const t = useMessages(themeAppPartsMessages);
  const inLine = useNamesInLine();
  if (!usage || usage.parts.length === 0) return null;
  const drawn = usage.parts.some((part) => part.kind === "skin" || part.kind === "section_skin");
  const sections = usage.parts.filter((part) => part.kind === "section" || part.kind === "product_block").map((part) => part.name ?? part.type.replaceAll("_", " "));
  return (
    <Alert variant="warning" data-theme-app-fallback>
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>{t("fallbackTitle", { name })}</AlertTitle>
      <AlertDescription>
        {drawn ? <p>{t("fallbackDesign")}</p> : null}
        {sections.length > 0 ? <p>{t("fallbackSections", { count: sections.length, sections: inLine(sections, usage.more) })}</p> : null}
      </AlertDescription>
    </Alert>
  );
}

/** What buyers miss, a line for each app that is off and one for what no app draws. */
export function useNotShownLines({ off, gone }: ThemePartsNotShown): Array<{ app: string | null; text: string }> {
  const t = useMessages(themeAppPartsMessages);
  const inLine = useNamesInLine();
  const lines = off.map(({ id, name, draws, sections }) => ({ app: id as string | null, text: draws ? t("off", { name }) : t("offSections", { name, count: sections.length, sections: inLine(sections) }) }));
  return gone.length === 0 ? lines : [...lines, { app: null, text: t("gone", { count: gone.length, sections: inLine(gone.map(({ name }) => name)) }) }];
}

/** The same, before a theme is published. Nothing when buyers miss nothing. */
export function ThemePartsNotShownNote({ parts }: { parts: ThemePartsNotShown }) {
  const lines = useNotShownLines(parts);
  if (lines.length === 0) return null;
  return (
    <Alert variant="warning" data-theme-parts-not-shown>
      <TriangleAlert aria-hidden="true" />
      <AlertDescription>{lines.map(({ app, text }) => <p key={app ?? ""}>{text}</p>)}</AlertDescription>
    </Alert>
  );
}

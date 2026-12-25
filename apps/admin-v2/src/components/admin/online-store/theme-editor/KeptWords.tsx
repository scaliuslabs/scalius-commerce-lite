/**
 * What a merchant wrote in an app part the store does not show, to read and
 * copy: nothing declares its fields any more, so the words stand alone.
 */
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";

/** An option's value, an id or a colour (`center`, `media_x1`, `#fff`): stored text nobody wrote. */
const CODE = /^(?:[a-z][\w-]*|#[0-9a-f]+)$/;

function words(value: unknown): string[] {
  if (typeof value === "string") return value.trim() === "" || CODE.test(value) ? [] : [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(words);
}

export function KeptWords({ values }: { values: unknown }) {
  const t = useMessages(themeEditorFull);
  const kept = words(values);
  if (kept.length === 0) return null;
  return (
    <div className="space-y-1" data-kept-words>
      <p className="text-body font-medium">{t("keptWords")}</p>
      <ul className="space-y-1 text-body">
        {kept.map((text, index) => <li key={index} className="whitespace-pre-line wrap-anywhere">{text}</li>)}
      </ul>
    </div>
  );
}

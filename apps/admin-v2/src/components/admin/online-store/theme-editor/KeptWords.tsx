/**
 * What a merchant wrote in an app part the store does not show, to read and
 * copy: nothing declares its fields any more, so the words stand alone.
 */
import { storefrontPartWords } from "@scalius/shared/storefront-theme";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";

export function KeptWords({ values }: { values: unknown }) {
  const t = useMessages(themeEditorFull);
  const kept = storefrontPartWords(values);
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

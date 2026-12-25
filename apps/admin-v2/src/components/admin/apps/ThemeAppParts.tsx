// The theme parts an app draws, in plain words: the warning in the
// deactivate and uninstall confirmations (the published parts that fall back
// to the store's own design), and the parts a theme names and the store does
// not show (by app, why, and a link to the app's page).
import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { useMessages } from "~/i18n";
import { themeAppPartsMessages } from "~/i18n/theme-app-parts";
import { themeAppPartText, type ThemeAppPart, type ThemePartsNotShown } from "./theme-app-parts";

/** Most parts of one app a list names; the rest are counted. */
const PARTS_LISTED = 12;

function ThemeAppPartList({ parts, more }: { parts: readonly ThemeAppPart[]; more: number }) {
  const t = useMessages(themeAppPartsMessages);
  return (
    <ul className="list-disc space-y-0.5 ps-5" data-theme-app-parts>
      {parts.map((part) => <li key={part.path}>{themeAppPartText(part, t)}</li>)}
      {more > 0 ? <li>{t("partsMore", { count: more })}</li> : null}
    </ul>
  );
}

/** Before an app stops: the published theme's parts it draws. Nothing when it draws none. */
export function ThemeAppFallbackNotice({ name, usage, action }: {
  name: string;
  usage: { parts: readonly ThemeAppPart[]; more: number } | undefined;
  action: "deactivate" | "uninstall";
}) {
  const t = useMessages(themeAppPartsMessages);
  if (!usage || usage.parts.length === 0) return null;
  return (
    <Alert variant="warning" data-theme-app-fallback>
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>{t("fallbackTitle", { name })}</AlertTitle>
      <AlertDescription>
        <p>{t(action === "deactivate" ? "fallbackDeactivate" : "fallbackUninstall", { name })}</p>
        <ThemeAppPartList parts={usage.parts} more={usage.more} />
      </AlertDescription>
    </Alert>
  );
}

/** The parts a theme names and the store does not show: by app, why, and where to look. Nothing when there are none. */
export function ThemePartsNotShownAlert({ groups }: { groups: readonly ThemePartsNotShown[] }) {
  const t = useMessages(themeAppPartsMessages);
  if (groups.length === 0) return null;
  return (
    <Alert variant="warning" data-theme-parts-not-shown>
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>{t("notShownTitle")}</AlertTitle>
      <AlertDescription>
        <div className="space-y-3">
          {groups.map(({ pluginId, name, reason, parts }) => (
            <div key={pluginId} className="space-y-1" data-theme-app={pluginId}>
              <p>{t(`notShown_${reason}`, { name: name ?? pluginId })}</p>
              <ThemeAppPartList parts={parts.slice(0, PARTS_LISTED)} more={Math.max(0, parts.length - PARTS_LISTED)} />
              {reason === "off" ? (
                <Link to="/admin/apps/$pluginId" params={{ pluginId }} className="font-medium text-link hover:underline">{t("openApp", { name: name ?? pluginId })}</Link>
              ) : reason === "missing" ? (
                <Link to="/admin/apps" className="font-medium text-link hover:underline">{t("openApps")}</Link>
              ) : null}
            </div>
          ))}
        </div>
      </AlertDescription>
    </Alert>
  );
}

/**
 * An app section's settings in the theme editor: the form drawn from the
 * fields its app declares, or why the store does not show it (its app is off,
 * or no longer has the section) with the words it keeps.
 */
import type { StorefrontAppSection } from "@scalius/shared/storefront-theme";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import { appSectionFieldPrefix, themeAppFields, type AppSettingValues } from "../schema-form/app-settings";
import { AppSettingFields } from "../schema-form/AppSettingFields";
import type { MediaPreviews } from "../schema-form/media-previews";
import { KeptWords } from "./KeptWords";
import type { AppSectionEntry } from "./section-names";
import { StorefrontProblemNotice } from "~/components/admin/apps/StorefrontProblemNotice";

/**
 * A rejected save's issues (by data path under the section's `settings`) as
 * messages by setting key, plus the first one no field shows.
 */
function issuesByKey(issues: ReadonlyMap<string, string> | undefined): { fields: Map<string, string>; other: string | null } {
  const fields = new Map<string, string>();
  let other: string | null = null;
  for (const [path, message] of issues ?? []) {
    const key = /^values\.([^.]+)/.exec(path)?.[1];
    if (key) {
      if (!fields.has(key)) fields.set(key, message);
    } else {
      other ??= message;
    }
  }
  return { fields, other };
}

export function AppSectionSettings({ section, entry, goneFrom, issues, media, onChange }: {
  section: StorefrontAppSection;
  /** The app's section as the workspace offers it; absent while the app is not active or no longer has it. */
  entry: AppSectionEntry | undefined;
  /** The running app that no longer has the section. */
  goneFrom: string | null;
  issues?: ReadonlyMap<string, string>;
  media: MediaPreviews;
  onChange: (values: AppSettingValues) => void;
}) {
  const t = useMessages(themeEditorFull);
  if (!entry) {
    return (
      <div className="space-y-4">
        <p role="status" className="text-body text-muted-foreground">{goneFrom ? t("partGoneHelp", { app: goneFrom }) : t("appInactiveHelp")}</p>
        <KeptWords values={section.settings.values} />
      </div>
    );
  }
  const { fields, other } = issuesByKey(issues);
  const [pluginId = "", type = ""] = section.settings.app.split("/");
  const description = entry.section.description;
  return (
    <div className="space-y-4">
      <p className="text-body text-muted-foreground">
        {description ? `${description} ` : null}
        {t("appFrom", { app: entry.app.name })}
      </p>
      <StorefrontProblemNotice appId={pluginId} part={{ kind: "section", type }} />
      {other ? <p role="alert" className="text-body text-destructive">{other}</p> : null}
      {themeAppFields(entry.section.settings).length > 0 ? (
        <AppSettingFields
          idPrefix={appSectionFieldPrefix(section.id)}
          fields={entry.section.settings}
          values={section.settings.values}
          errors={fields}
          media={media}
          onChange={onChange}
        />
      ) : (
        <p className="text-body text-muted-foreground">{t("appNoSettings")}</p>
      )}
    </div>
  );
}

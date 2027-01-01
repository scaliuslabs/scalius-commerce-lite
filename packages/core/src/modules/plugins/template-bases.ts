// An app update replaces its manifest, and with it the only copy of the
// templates a store's theme may stand on. Before it does, each of the app's
// templates the store's theme uses (the live theme, the draft or a remembered
// design) and stands on in that very release is kept as a base
// (`theme_template_releases`, source `update`): a theme names its release
// (`apps.templateRelease`); one that names none is taken to stand on the
// release replaced, where the store kept no record at all. A template update
// then merges against it (`planStorefrontTemplateUpdate`). Written in the
// update's own batch, so it records exactly the release the update replaces.
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { themeSettings, themeSettingsDrafts, themeTemplateReleases, themeTemplateDesigns } from "@scalius/database/schema";
import { storefrontTemplateReleaseOf } from "@scalius/shared/storefront-theme";
import type { PluginManifest } from "@scalius/shared/plugins";

/** The installation an update replaces: its manifest (null when it no longer reads) and release. */
export interface TemplateBaseRelease {
  manifest: PluginManifest | null;
  version?: string;
}

/**
 * The statements that keep, before an app update, the replaced release of
 * each of its templates the store's theme stands on. Empty when the app ships
 * no template, the store uses none of them, the store has them already, or
 * the replaced manifest no longer reads.
 */
export async function themeTemplateBasesBeforeUpdate(db: Database, pluginId: string, previous: TemplateBaseRelease) {
  const templates = previous.manifest?.storefront.templates ?? [];
  if (templates.length === 0 || !previous.version) return [];
  const keys = templates.map((template) => `${pluginId}/${template.id}`);
  const [used, recorded] = await Promise.all([
    usedTemplates(db),
    db.select({ key: themeTemplateReleases.template, release: themeTemplateReleases.release }).from(themeTemplateReleases).where(inArray(themeTemplateReleases.template, keys)),
  ]);
  return templates.flatMap((template) => {
    const key = `${pluginId}/${template.id}`;
    const release = storefrontTemplateReleaseOf(template);
    const kept = recorded.filter((row) => row.key === key);
    const stands = used.some((each) => each.key === key && (each.release === null ? kept.length === 0 : each.release === release));
    if (!stands || kept.some((row) => row.release === release)) return [];
    return [db.insert(themeTemplateReleases).values({
      template: key,
      release,
      pluginId,
      appVersion: previous.version!,
      themeVersion: template.themeVersion,
      theme: JSON.stringify(template.theme ?? {}),
      source: "update",
      recordedAt: sql`unixepoch()`,
    }).onConflictDoNothing()];
  });
}

/** The app templates the store's theme uses, each with the release it names: the live theme's, the draft's and each remembered design's. */
async function usedTemplates(db: Database): Promise<Array<{ key: string; release: string | null }>> {
  const of = (column: typeof themeSettings.colors | typeof themeSettingsDrafts.theme | typeof themeTemplateDesigns.theme) => ({
    key: sql<string | null>`json_extract(${column}, '$.apps.template')`,
    release: sql<string | null>`json_extract(${column}, '$.apps.templateRelease')`,
  });
  const [live, draft, designs] = await Promise.all([
    db.select(of(themeSettings.colors)).from(themeSettings),
    db.select(of(themeSettingsDrafts.theme)).from(themeSettingsDrafts),
    db.select(of(themeTemplateDesigns.theme)).from(themeTemplateDesigns),
  ]);
  return [...live, ...draft, ...designs].flatMap(({ key, release }) => (typeof key === "string" ? [{ key, release }] : []));
}

/**
 * When an app is uninstalled, the bases of its templates the store's theme no
 * longer uses go with it (one it still uses stays: a reinstall's update
 * merges against it).
 */
export async function themeTemplateBasesAfterUninstall(db: Database, pluginId: string) {
  const used = [...new Set((await usedTemplates(db)).map(({ key }) => key))];
  return [db.delete(themeTemplateReleases).where(and(
    eq(themeTemplateReleases.pluginId, pluginId),
    ...(used.length > 0 ? [notInArray(themeTemplateReleases.template, used)] : []),
  ))];
}

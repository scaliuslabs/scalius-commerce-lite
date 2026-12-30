// The two columns that say who may answer the store's search: the catalogue
// settings row (the merchant's choice) and the active apps registered at the
// search port. They ride a statement a search runs anyway (the public reader's
// clock statement, apps/api/src/cache-frontier.ts), so a store without a
// search app pays two index probes and no read. Plain SQL with nothing
// imported but `sql`: that statement runs before the catalogue's code loads.
// `storeSearchAppsOf` (modules/catalog search-app.ts) reads the row.
import { sql } from "drizzle-orm";

export interface SearchAppsRow {
  /** The `catalog` settings document as stored, or null. */
  readonly searchSettings: string | null;
  /** The registered search apps that are on: a JSON array, numbers as text (PostgreSQL's `json_object` takes text alone). */
  readonly searchApps: string | null;
}

export const SEARCH_APPS_COLUMNS = {
  searchSettings: sql`(SELECT search_settings."value" FROM "settings" AS search_settings WHERE search_settings."category" = 'catalog' AND search_settings."key" = 'document')`,
  searchApps: sql`(SELECT json_group_array(json_object(
      'id', search_app."plugin_id", 'revision', CAST(search_install."revision" AS TEXT), 'installedAt', CAST(search_install."installed_at" AS TEXT),
      'failures', CAST(search_app."circuit_failures" AS TEXT), 'openUntil', CAST(search_app."circuit_open_until" AS TEXT),
      'asksDay', CAST(search_app."asks_day" AS TEXT), 'asks', CAST(search_app."asks" AS TEXT)))
    FROM "plugin_registrations" AS search_app
    INNER JOIN "plugin_installations" AS search_install ON search_install."plugin_id" = search_app."plugin_id" AND search_install."status" = 'active'
    WHERE search_app."kind" = 'provider' AND search_app."name" = 'search')`,
} as const;

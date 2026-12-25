// The installed apps that name countries: made for some (`countries` in the
// manifest), or loading a country's delivery places (`features[].deliveryPlaces`).
import type { Database } from "@scalius/database/client";
import { pluginInstallations } from "@scalius/database/schema";
import { asc, or } from "drizzle-orm";
import { containsText } from "../../utils/text-match";
import { toPluginInstallation, type PluginInstallation } from "./installations";

/**
 * Every installed app whose manifest names countries anywhere, in id order,
 * so a page that asks by country never reads a manifest that names none (a
 * theme's is large). The caller compares the fields it means.
 */
export async function listPluginsNamingCountries(db: Database): Promise<PluginInstallation[]> {
  const rows = await db.select().from(pluginInstallations)
    .where(or(containsText(pluginInstallations.manifestJson, '"countries":'), containsText(pluginInstallations.manifestJson, '"deliveryPlaces":')))
    .orderBy(asc(pluginInstallations.pluginId)).all();
  return rows.map(toPluginInstallation).filter((installation) => installation !== null);
}

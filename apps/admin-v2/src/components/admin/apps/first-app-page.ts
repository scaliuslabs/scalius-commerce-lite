// Where staff start whose whole access is an app's (a cashier). Loaded by the
// dashboard's guard for them alone (routes/admin.tsx).
import type { QueryClient } from "@tanstack/react-query";
import { getLocale } from "~/i18n";
import { appSurfacesQueryOptions } from "~/lib/api-query-options/apps";
import { appNavPages } from "./ui/surfaces";

/** The first page or full screen an app gives them; null when there is none, or it cannot be asked. */
export async function firstAppPage(queryClient: QueryClient): Promise<string | null> {
  const apps = await queryClient.ensureQueryData(appSurfacesQueryOptions()).catch(() => []);
  return appNavPages(apps, getLocale())[0]?.to ?? null;
}

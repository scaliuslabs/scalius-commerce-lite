import { joinPlatformUrl, normalizeDashboardUrl } from "@scalius/shared/platform-config";
import { ValidationError } from "./api-error";

/**
 * A page of the dashboard as a full link for staff. The dashboard may be
 * served under a path (`https://shop.example/dashboard`), which every link
 * keeps; the origin alone is another page there.
 */
export function dashboardLink(env: Pick<Env, "BETTER_AUTH_URL">, path: string): string {
  const dashboardUrl = normalizeDashboardUrl(env.BETTER_AUTH_URL?.trim());
  if (!dashboardUrl) throw new ValidationError("The dashboard's address is not set up on this store");
  return joinPlatformUrl(dashboardUrl, path);
}

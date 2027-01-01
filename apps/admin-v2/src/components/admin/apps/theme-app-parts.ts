import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";

/** The running app that no longer has the part of `key` (`<plugin id>/<part>`); null while its app is off or not installed. */
export function goneFromApp(apps: readonly ThemeWorkspaceDocument["apps"][number][], key: string): string | null {
  return apps.find((app) => app.id === key.split("/")[0])?.name ?? null;
}

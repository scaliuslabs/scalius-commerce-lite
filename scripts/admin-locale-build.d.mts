// Types for scripts/admin-locale-build.mjs (imported by apps/admin-v2/vite.config.ts).

import type { InlineConfig, Plugin, parseAst } from "vite";

export type DashboardLocale = "en" | "bn";
export declare const DASHBOARD_LOCALES: DashboardLocale[];
export declare const HALF_QUERY: string;
export declare const LOCALE_STORAGE_KEY: string;
export interface LocaleBuildShared {
  html: Record<string, string>;
  graphs: Record<string, unknown>;
  /** The planned file of each merged shared module; null until the planning build ran. */
  fileOf: ReadonlyMap<string, string> | null;
}
export interface LocaleBuildOverrides {
  root?: string;
  logLevel?: InlineConfig["logLevel"];
  outDir?: string;
  /** The run that only learns the chunks and writes nothing. */
  planning?: boolean;
  shared: LocaleBuildShared;
}
export declare function splitCatalogModule(
  code: string,
  options: { parse: typeof parseAst; fileName: string; keep: DashboardLocale; load?: DashboardLocale; half?: boolean },
): string | null;
export declare function composeLocaleShell(htmlByLocale: Record<string, string>, locales?: DashboardLocale[]): string;
export declare function adminLocaleBuild(options: {
  locale: DashboardLocale;
  locales?: DashboardLocale[];
  parse: typeof parseAst;
  build: (config: InlineConfig) => Promise<unknown>;
  configFor: (locale: DashboardLocale, overrides: LocaleBuildOverrides) => InlineConfig;
  planning?: boolean;
  shared?: LocaleBuildShared;
}): Plugin;

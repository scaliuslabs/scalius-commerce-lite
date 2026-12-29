import { version } from "../../../../package.json";

/** The version this dashboard was built from: the one release number the whole store has. */
export const STORE_VERSION: string = version;

/** Where help lives (the README's own links): questions go to the community, problems to the issue tracker. */
export const HELP_LINKS = {
  questions: "https://scalius.com/discord",
  problem: "https://github.com/scaliuslabs/scalius-commerce-lite/issues",
  /** What this version brought. */
  version: `https://github.com/scaliuslabs/scalius-commerce-lite/releases/tag/v${STORE_VERSION}`,
  /** How an app gets into a store (the SDK's "Install an app in a store"). */
  addApps: "https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/packages/plugin-sdk/docs/cli.md#install-an-app-in-a-store",
} as const;

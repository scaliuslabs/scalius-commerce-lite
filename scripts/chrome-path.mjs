import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const COMMANDS = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
const MAC_APPS = ["Google Chrome", "Chromium", "Microsoft Edge"];

/** The Chrome or Chromium to drive: `explicit` (a path or a command), CHROME_BIN, CHROMIUM_BIN, the PATH, then the macOS apps. */
export function chromeExecutable(explicit, { env = process.env, exists = existsSync } = {}) {
  const onPath = (command) => (env.PATH ?? "").split(delimiter).filter(Boolean).map((directory) => join(directory, command)).find(exists);
  const named = explicit || env.CHROME_BIN || env.CHROMIUM_BIN;
  const found = named
    ? (exists(named) ? named : onPath(named))
    : COMMANDS.map(onPath).find(Boolean)
      ?? ["/Applications", join(env.HOME ?? "/", "Applications")].flatMap((directory) => MAC_APPS.map((app) => join(directory, `${app}.app`, "Contents/MacOS", app))).find(exists);
  if (!found) throw new Error(named ? `No Chrome at ${named}.` : "Install Chrome or Chromium, or set CHROME_BIN.");
  return found;
}

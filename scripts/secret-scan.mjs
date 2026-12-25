// What build output may not say (scripts/check-dist-secrets.mjs) and, because
// a packed app ends up in that output, what an app's package may not say either
// (scripts/plugin-package.mjs): a secret name bound to a value, an inlined
// env. Messages carry names, never values.
import { RUNTIME_SECRET_PURPOSES } from "../packages/shared/src/runtime-secrets.ts";
import { escapeRegExp } from "./text-escape.mjs";

/** The installed Worker secrets (apps/*\/src/env.d.ts). Never named in browser output. */
export const INSTALLED_SECRET_NAMES = Object.freeze(["SCALIUS_SECRET", "CREDENTIAL_ENCRYPTION_KEY"]);

/** Every name that holds a credential on some deployment path. */
export const KNOWN_SECRET_NAMES = Object.freeze([
  ...INSTALLED_SECRET_NAMES,
  ...Object.keys(RUNTIME_SECRET_PURPOSES),
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",
  "POSTGRES_DATABASE_URL",
  "CLOUDFLARE_API_TOKEN",
]);

// The keys Astro and Vite put in `import.meta.env` without any env file.
const BUILT_IN_IMPORT_META_ENV_KEYS = new Set(["ASSETS_PREFIX", "BASE_URL", "DEV", "MODE", "PROD", "SITE", "SSR"]);
function objectKeys(body) {
  return [...body.matchAll(/(?:^|[,{])\s*(\\?["'`]?)([A-Za-z_$][\w$]*)\1\s*:/g)].map((m) => m[2]);
}

/**
 * Violations in one file's text. `browser` marks output served to browsers.
 * Messages carry names only.
 */
export function scanText(text, { names, browser = false, canaries = [], paths = [] }) {
  const found = [];
  if (paths.some((path) => path && text.includes(path))) found.push("names the machine that built it (checkout path or home directory)");
  // Astro/Vite `import.meta.env` objects: `{ BASE_URL: "/", ..., MODE: "production", ... }`.
  for (const match of text.matchAll(/\{([^{}]*\bMODE\\?["'`]?\s*:[^{}]*)\}/g)) {
    const keys = objectKeys(match[1]);
    if (!keys.includes("BASE_URL")) continue;
    const extra = keys.filter((key) => !BUILT_IN_IMPORT_META_ENV_KEYS.has(key));
    if (extra.length > 0) found.push(`import.meta.env carries ${[...new Set(extra)].join(", ")}`);
  }
  // Astro's private-env merge: Object.assign({...import.meta.env}, { NAME: "value" }).
  for (const match of text.matchAll(/Object\.assign\(\s*\{[^{}]*\bMODE\b[^{}]*\}\s*,\s*\{([^{}]*)\}\s*\)/g)) {
    const keys = objectKeys(match[1]);
    if (keys.length > 0) found.push(`private env inlined: ${[...new Set(keys)].join(", ")}`);
  }
  for (const name of names) {
    if (!text.includes(name)) continue;
    const bound = new RegExp(
      `(?<![\\w$])\\\\?["'\`]?${escapeRegExp(name)}\\\\?["'\`]?\\s*[:=]\\s*(\\\\?["'\`])((?:(?!\\1)[^\\n])*)\\1`,
      "g",
    );
    for (const match of text.matchAll(bound)) {
      if (RUNTIME_SECRET_PURPOSES[name] === match[2]) continue;
      found.push(`${name} is bound to a string literal`);
      break;
    }
    if (browser && INSTALLED_SECRET_NAMES.includes(name) && new RegExp(`\\b${name}\\b`).test(text)) {
      found.push(`${name} is named in browser output`);
    }
  }
  for (const [index, canary] of canaries.entries()) {
    if (canary && text.includes(canary)) found.push(`canary #${index + 1} found`);
  }
  return [...new Set(found)];
}

// What a packed app may hold, and what an installed one still holds.
//
// A packed app is somebody else's compiled code, the SDK's included, so our
// source policies (scripts/check-source-policies.mjs) say nothing useful about
// it. These checks do: `validate`, `pack`, `verify`, `plugin add` and the
// store's build (`pnpm plugin check`) all run them, so what would stop a
// merchant's deploy stops on the developer's computer first. A pattern cannot
// stop a determined author; what holds against one is the store's: a Super
// Admin's approval, the sanitizer, the Content-Security-Policy and the bridge.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KNOWN_SECRET_NAMES, scanText } from "./secret-scan.mjs";

const REMOTE_CODE = [
  /(?:^|[;}\n])\s*(?:import|export)\b[^;"'`()]*["'](?:https?:)?\/\//,
  /\bimport\s*\(\s*(?:\/\*[^]*?\*\/\s*)*["'`](?:https?:)?\/\//,
];
/** A private key with its body (an app that parses PEM names only the header), or a live key by its published prefix. */
const LIVE_SECRET = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----(?:\\[nr]|\s)*[A-Za-z0-9+/]{40}|\b[sr]k_live_[A-Za-z0-9]{16}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36}/;
const SECRET_IN_URL = [
  /[?&](?:access_token|api_key|apikey|token|key)=\$\{/i,
  /[?&](?:access_token|api_key|apikey|token|key)=["'`]\s*\+/i,
  /\bsearchParams\s*\.\s*(?:set|append)\(\s*["'`](?:access_token|api_key|apikey|token|key)["'`]\s*,/i,
];
/** Text written into the page as HTML; emptying an element (`innerHTML = ""`) is not one. */
const HTML_SINK = /\.(?:inner|outer)HTML\s*\+?=(?!=)(?!\s*(?:""|''|``))|\.insertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\(|\.setHTMLUnsafe\s*\(|\.createContextualFragment\s*\(|\.srcdoc\s*=(?!=)/;
const UNLOAD_LISTENER = /addEventListener\(\s*["'`](?:before)?unload["'`]|\bon(?:before)?unload\s*=(?!=)/;

/**
 * The findings on a packed app's files, `[path in the package, bytes or text]`
 * pairs: `{ level: "fail" | "warn", where, message }`, the message saying what
 * to do. Only code is read; images and fonts have their own checks.
 */
export function packageFindings(files) {
  const findings = [];
  for (const [where, content] of files) {
    if (!where.endsWith(".js")) continue;
    const text = typeof content === "string" ? content : Buffer.from(content).toString("utf8");
    const add = (level, message) => findings.push({ level, where, message });
    const island = where.startsWith("storefront/islands/");
    if (REMOTE_CODE.some((pattern) => pattern.test(text))) {
      add("fail", "imports code from another website, which a store never loads. Install it with npm so it is packed with the app; a provider's own page script goes in storefront.scripts.");
    }
    if (LIVE_SECRET.test(text)) add("fail", "holds a private key or a live API key, which everybody with the package can read. Revoke it, and ask for it in a setting of type \"secret\".");
    for (const problem of scanText(text, { names: KNOWN_SECRET_NAMES, browser: island || where === "storefront/pixel.js" })) {
      add("fail", `${problem}, and a store's deploy refuses a build that says so. Rename the value, or read it from the app's settings.`);
    }
    if (where === "plugin.js" && SECRET_IN_URL.some((pattern) => pattern.test(text))) {
      add("warn", "puts a key or token into a web address, which the other side's logs keep. Send it in a header when the provider takes one.");
    }
    if (island && HTML_SINK.test(text)) {
      add("warn", "writes text into the page as HTML (innerHTML or alike), so words from a buyer or a merchant could run as code. Set textContent, or show markup the component already drew.");
    }
    if (island && UNLOAD_LISTENER.test(text)) add("warn", "listens for unload or beforeunload, so Back loads the store's page again instead of showing it at once. Use pagehide.");
  }
  return findings;
}

/** Throws the first finding a store refuses; answers the warnings. */
export function requirePackage(files, name) {
  const findings = packageFindings(files);
  const refused = findings.find((finding) => finding.level === "fail");
  if (refused) throw new Error(`${name}: ${refused.where} ${refused.message}`);
  return findings;
}

// ── Installed packages ───────────────────────────────────────────────────

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Where `plugin add` got the package at `directory` (`{ registry | local, id, files? }`), or null for a folder it did not make. */
export function installedOrigin(directory) {
  try {
    const { scalius } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return scalius?.registry !== undefined || scalius?.local !== undefined ? scalius : null;
  } catch {
    return null;
  }
}

/** Why the installed package at `directory` is not what `plugin add` wrote, or null. `files` are the digests it recorded. */
export function changedInstalledFile(directory, { files = {} }) {
  for (const [path, sha256] of Object.entries(files)) {
    if (!existsSync(join(directory, path))) return `${path} is missing`;
    if (digest(readFileSync(join(directory, path))) !== sha256) return `${path} was changed after the app was added`;
  }
  return null;
}

/** Types for the store's compiler: the API imports the package's plugin.js, which has none. */
export const PACKAGE_DECLARATION = "// Written by `pnpm plugin add`: this app is compiled code from outside this repository.\ndeclare const plugin: unknown;\nexport default plugin;\n";

/** Writes package.json for the package files in `directory` (`[path, bytes]` pairs, already written), with the digest of each. */
export function writePackageRecord(directory, { name, version, origin, files }) {
  writeFileSync(join(directory, "package.json"), `${JSON.stringify({
    name,
    version,
    private: true,
    type: "module",
    exports: { ".": "./plugin.js" },
    scalius: { ...origin, files: Object.fromEntries(files.map(([path, bytes]) => [path, digest(bytes)]).sort(([left], [right]) => (left < right ? -1 : 1))) },
  }, null, 2)}\n`);
}

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Built files whose text can name another built file. */
const TEXT_FILE = /\.(?:m?js|css|html|json|xml|txt)$/u;
/** A built file's name inside a text: what the bundler writes, up to its extension. */
const FILE_TOKEN = /[\w$~@+-][\w$~@+.-]*\.[a-z0-9]+/giu;
/** `name.<the bundler's 8-character hash>.ext`, or a name without one. */
const BUILT_NAME = /^(.+?)(?:\.[\w-]{8})?(\.[a-z0-9]+)$/iu;

function* outputFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* outputFiles(path);
    else if (entry.isFile()) yield path;
  }
}

const digest = (...parts) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("base64url").slice(0, 8);
};

/** Tarjan's strongly connected components of `graph` (name -> names), every component after the ones it names. */
function componentsInOrder(graph) {
  const index = new Map();
  const low = new Map();
  const stack = [];
  const components = [];
  const visit = (name) => {
    index.set(name, index.size);
    low.set(name, index.get(name));
    stack.push(name);
    for (const next of graph.get(name)) {
      if (!index.has(next)) visit(next);
      if (stack.includes(next)) low.set(name, Math.min(low.get(name), low.get(next)));
    }
    if (low.get(name) === index.get(name)) components.push(stack.splice(stack.indexOf(name)));
  };
  for (const name of graph.keys()) if (!index.has(name)) visit(name);
  return components;
}

/**
 * The name of every built file (`files`: name -> bytes) from its own finished
 * bytes and those of every file it names, so one name always means one
 * content and a file no change reached keeps its name. Files that name each
 * other share one identity: a change in one renames them all.
 */
export function contentNames(files) {
  const graph = new Map([...files.keys()].sort().map((name) => [name, new Set()]));
  const texts = new Map();
  for (const [name, bytes] of files) {
    if (!TEXT_FILE.test(name)) continue;
    const text = bytes.toString("utf8");
    texts.set(name, text);
    for (const [token] of text.matchAll(FILE_TOKEN)) if (token !== name && files.has(token)) graph.get(name).add(token);
  }
  const names = new Map();
  for (const members of componentsInOrder(graph)) {
    const own = new Set(members);
    // A member's name inside its own group is the one it has without a hash.
    const settled = (name) => own.has(name)
      ? digest(texts.has(name) ? texts.get(name).replace(FILE_TOKEN, (token) => own.has(token) ? token.replace(BUILT_NAME, "$1$2") : names.get(token) ?? token) : files.get(name))
      : names.get(name);
    const group = members.length > 1 ? members.map(settled).sort() : [];
    for (const name of members) names.set(name, name.replace(BUILT_NAME, `$1.${digest(settled(name), ...group)}$2`));
  }
  // Two files with the same bytes stay two files: two copies of a module hold two states.
  const taken = new Map();
  for (const name of graph.keys()) {
    const next = names.get(name);
    const copies = taken.get(next) ?? 0;
    taken.set(next, copies + 1);
    if (copies > 0) throw new Error(`Two built storefront files are both ${next}: ${name} repeats another file's name and bytes.`);
  }
  return names;
}

/** `text` with every built file's old name replaced by its new one. */
export const withContentNames = (text, names) => text.replace(FILE_TOKEN, (token) => names.get(token) ?? token);

/**
 * Names every file under the build's asset directory by its content, and
 * rewrites those names wherever the finished build holds them (browser files,
 * the Worker's modules and the manifest). Browsers keep these files for a
 * year, so a deploy costs a returning buyer only the files it really changed.
 *
 * The bundler's own hash is not enough: Vite writes a script's preload list
 * after it named the script, so an entry could change its bytes and keep its
 * name. This runs on the finished files instead.
 */
export default function contentNamesIntegration() {
  let clientDir;
  let serverDir;
  let assets;
  return {
    name: "@scalius/content-names",
    hooks: {
      "astro:config:done": ({ config }) => {
        clientDir = fileURLToPath(config.build.client);
        serverDir = fileURLToPath(config.build.server);
        assets = config.build.assets;
      },
      "astro:build:done": () => renameBuild({ clientDir, serverDir, assets }),
    },
  };
}

export function renameBuild({ clientDir, serverDir, assets }) {
  const assetsDir = join(clientDir, assets);
  const paths = new Map();
  for (const path of outputFiles(assetsDir)) {
    if (paths.has(basename(path))) throw new Error(`Two built storefront files are called ${basename(path)}.`);
    paths.set(basename(path), path);
  }
  const names = contentNames(new Map([...paths].map(([name, path]) => [name, readFileSync(path)])));
  for (const dir of [clientDir, serverDir].filter((dir) => existsSync(dir))) {
    for (const path of outputFiles(dir)) {
      if (!TEXT_FILE.test(path)) continue;
      const text = readFileSync(path, "utf8");
      const next = withContentNames(text, names);
      if (next !== text) writeFileSync(path, next);
    }
  }
  for (const [name, path] of paths) renameSync(path, join(dirname(path), names.get(name)));
  return names;
}

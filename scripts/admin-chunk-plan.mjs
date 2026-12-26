// Which files the dashboard's shared code goes into.
//
// Rolldown makes one chunk for every set of screens that shares code: hundreds
// of files, most under 1 KiB, and more than a hundred to open one screen. Its
// own size threshold for merging them ignores what each screen then downloads
// for nothing (4 KiB of threshold put 100 KiB on every settings page). This
// plans the merges instead: two shared chunks become one where the files saved,
// over the screens that load both, outweigh the code sent to screens that load
// only one of them, and no screen may lose more than `PAGE_LOSS_BYTES` by it.
//
// The build runs once to learn its chunks, plans, and builds for real with each
// planned module assigned to its file (scripts/admin-locale-build.mjs).
import { HOT_ROUTES, LAZY_ONLY_MODULES, parseRouteTree, renderChunksByRoute, routeAncestry, staticClosure } from "./admin-route-graph.mjs";

/** What one more file costs a screen, in downloaded bytes: its headers, and text that compresses alone. */
const FILE_COST_BYTES = 450;
/** The part of it that is bytes, surely: what the promise below may spend (at 300, 39 of 124 screens grew, one by 7.6 KiB). */
const FILE_COST_FLOOR_BYTES = 60;
/** The most a screen may download beyond what its saved files give back (measured: 256 and 384 cost the average screen 0.4 to 0.6 KiB, 640 saves it 0.3, from 768 single screens grow). */
const PAGE_LOSS_BYTES = 640;
/** Compressed bytes per byte of a minified chunk. */
const COMPRESSED_RATIO = 0.4;
/** Everyday screens count four times; a dialog or card that loads later, a twentieth. */
const HOT_WEIGHT = 4;
const LAZY_WEIGHT = 0.05;

/** The files each screen renders from: its own page and loader chunks and its layouts'. */
function screens(chunks, routesDir, routeTree) {
  const parents = parseRouteTree(routeTree);
  const own = renderChunksByRoute(chunks, routesDir);
  return [...parents.keys()].sort().flatMap((route) => {
    const files = routeAncestry(route, parents).flatMap((file) => own.get(file) ?? []);
    return files.length > 0 ? [{ files, weight: HOT_ROUTES.includes(route) ? HOT_WEIGHT : 1, page: true }] : [];
  });
}

/**
 * Module id → the name of the planned file it goes into, for the modules of
 * merged chunks; every other module keeps the bundler's choice.
 *
 * `chunks`: `[{ fileName, isEntry, isDynamicEntry, imports, moduleIds, bytes }]`.
 */
export function planSharedChunks({ chunks, routesDir, routeTree }) {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const shell = staticClosure(chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName), byName);
  const later = chunks.filter((chunk) => !shell.has(chunk.fileName));
  // What loads code: every screen, then every module something imports on demand.
  const loads = [
    ...screens(later, routesDir, routeTree),
    ...later.filter((chunk) => chunk.isDynamicEntry).map((chunk) => ({ files: [chunk.fileName], weight: LAZY_WEIGHT, page: false })),
  ];
  const nodeOf = new Map(later.map((chunk) => [chunk.fileName, {
    chunks: [chunk], bytes: chunk.bytes * COMPRESSED_RATIO, loadedBy: new Set(), merged: false,
  }]));
  loads.forEach((load, index) => {
    for (const file of staticClosure(load.files, byName)) nodeOf.get(file)?.loadedBy.add(index);
  });

  const importsOf = (node) => new Set(node.chunks.flatMap((chunk) => chunk.imports.map((file) => nodeOf.get(file))).filter((next) => next && next !== node));
  /** The node and everything it imports: what a screen that starts to load it gets. */
  const withImports = (node) => {
    const seen = new Set([node]);
    for (const next of seen) for (const imported of importsOf(next)) seen.add(imported);
    return seen;
  };
  /** Whether merging would make the two import each other through a third file. */
  const makesCycle = (a, b) => [[a, b], [b, a]].some(([from, to]) => [...importsOf(from)].some((next) => next !== to && withImports(next).has(to)));

  /** Bytes won or lost by each screen when `a` and `b` become one file. */
  const effects = (a, b, fileCost) => {
    const change = new Map();
    for (const load of a.loadedBy) if (b.loadedBy.has(load)) change.set(load, fileCost);
    for (const [has, gets] of [[a, b], [b, a]]) {
      const missing = [...has.loadedBy].filter((load) => !gets.loadedBy.has(load));
      if (missing.length === 0) continue;
      for (const node of withImports(gets)) for (const load of missing) if (!node.loadedBy.has(load)) change.set(load, (change.get(load) ?? 0) - node.bytes);
    }
    return change;
  };
  const worth = (a, b) => [...effects(a, b, FILE_COST_BYTES)].reduce((sum, [load, bytes]) => sum + loads[load].weight * bytes, 0);
  /** The most a merge can be worth: the files alone, without what they import. */
  const bound = (a, b) => {
    let value = 0;
    for (const load of a.loadedBy) value += loads[load].weight * (b.loadedBy.has(load) ? FILE_COST_BYTES : -b.bytes);
    for (const load of b.loadedBy) if (!a.loadedBy.has(load)) value -= loads[load].weight * a.bytes;
    return value;
  };

  // Code that must not ride along (LAZY_ONLY_MODULES) stays in its own file: a screen gets it only by importing it.
  const alone = (chunk) => chunk.moduleIds.some((id) => LAZY_ONLY_MODULES.some((rule) => rule.pattern.test(id.split("\\").join("/"))));
  let nodes = later.filter((chunk) => !chunk.isDynamicEntry && !alone(chunk)).map((chunk) => nodeOf.get(chunk.fileName))
    .sort((a, b) => (a.chunks[0].moduleIds[0] < b.chunks[0].moduleIds[0] ? -1 : 1));
  const balance = loads.map(() => 0);
  const candidates = [];
  const consider = (a, b) => {
    const value = bound(a, b);
    if (value > 0) candidates.push({ a, b, value });
  };
  nodes.forEach((a, index) => nodes.slice(index + 1).forEach((b) => consider(a, b)));

  while (candidates.length > 0) {
    let best = 0;
    for (let index = 1; index < candidates.length; index += 1) if (candidates[index].value > candidates[best].value) best = index;
    const { a, b, value } = candidates[best];
    candidates[best] = candidates.at(-1);
    candidates.pop();
    if (a.merged || b.merged) continue;
    // Weighed in full only once it leads: with its imports, and after earlier merges moved what screens load.
    const now = worth(a, b);
    if (now <= 0) continue;
    if (now < value - 1) {
      candidates.push({ a, b, value: now });
      continue;
    }
    const change = [...effects(a, b, FILE_COST_FLOOR_BYTES)].filter(([load]) => loads[load].page);
    if (change.some(([load, bytes]) => bytes < 0 && balance[load] + bytes < -PAGE_LOSS_BYTES)) continue;
    if (makesCycle(a, b)) continue;
    for (const [load, bytes] of change) balance[load] += bytes;
    const node = { chunks: [...a.chunks, ...b.chunks], bytes: a.bytes + b.bytes, loadedBy: new Set([...a.loadedBy, ...b.loadedBy]), merged: false };
    a.merged = b.merged = true;
    for (const chunk of node.chunks) nodeOf.set(chunk.fileName, node);
    for (const imported of withImports(node)) for (const load of node.loadedBy) imported.loadedBy.add(load);
    nodes = nodes.filter((other) => !other.merged);
    for (const other of nodes) consider(other, node);
    nodes.push(node);
  }

  const fileOf = new Map();
  nodes.filter((node) => node.chunks.length > 1).forEach((node, index) => {
    for (const chunk of node.chunks) for (const id of chunk.moduleIds) fileOf.set(id, `admin-shared~${index}`);
  });
  return fileOf;
}

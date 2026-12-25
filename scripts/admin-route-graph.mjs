// The dashboard's screens in its built chunks: which files a route renders from and what they import.

/** The screens merchants live in: they must never pay for another screen's tools. */
export const HOT_ROUTES = [
  "admin/index.tsx",
  "admin/orders/_list/index.tsx",
  "admin/orders/$orderId/index.tsx",
  "admin/products/index.tsx",
  "admin/products/$productId/edit.tsx",
  "admin/inventory/index.tsx",
  "admin/customers/index.tsx",
];

// ── Route tree ─────────────────────────────────────────────────────────────

/** Route file (relative to src/routes, with .tsx) → its parent's route file, or null at the root. */
export function parseRouteTree(source) {
  const fileByImport = new Map();
  for (const match of source.matchAll(/import \{ Route as (\w+)Import \} from '\.\/routes\/([^']+)'/g)) {
    fileByImport.set(match[1], `${match[2]}.tsx`);
  }
  const parentByFile = new Map();
  for (const file of fileByImport.values()) parentByFile.set(file, null);
  for (const match of source.matchAll(/const (\w+) =\s*(\w+)Import\.update\(\{[\s\S]*?getParentRoute: \(\) => (\w+),/g)) {
    const file = fileByImport.get(match[2]);
    const parentFile = fileByImport.get(match[3]);
    if (file) parentByFile.set(file, parentFile && parentFile !== "__root.tsx" ? parentFile : null);
  }
  return parentByFile;
}

export function routeAncestry(routeFile, parentByFile) {
  const chain = [];
  for (let file = routeFile; file; file = parentByFile.get(file) ?? null) chain.unshift(file);
  return chain;
}

// ── Bundle graph ───────────────────────────────────────────────────────────

/**
 * `chunks`: [{ fileName, isEntry, imports, moduleIds }]. Returns the chunk
 * file names that carry each route file's lazy page component and loader
 * (both load before the page renders).
 */
export function renderChunksByRoute(chunks, routesDir) {
  const byRoute = new Map();
  const prefix = `${routesDir.split("\\").join("/")}/`;
  for (const chunk of chunks) {
    for (const id of chunk.moduleIds) {
      const normalized = id.split("\\").join("/");
      const split = normalized.match(/\?tsr-split=(?:component|loader)$/);
      if (!split || !normalized.startsWith(prefix)) continue;
      const routeFile = normalized.slice(prefix.length, -split[0].length);
      const list = byRoute.get(routeFile) ?? [];
      list.push(chunk.fileName);
      byRoute.set(routeFile, list);
    }
  }
  return byRoute;
}

/** The chunks plus everything they import statically. */
export function staticClosure(fileNames, chunkByName) {
  const seen = new Set();
  const pending = [...fileNames];
  while (pending.length > 0) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const imported of chunkByName.get(name)?.imports ?? []) pending.push(imported);
  }
  return seen;
}

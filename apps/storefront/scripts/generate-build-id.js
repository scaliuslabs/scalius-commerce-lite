#!/usr/bin/env node
/**
 * Writes src/config/build-id.ts: BUILD_ID, a hash of everything that shapes
 * the storefront's JS and CSS, before a build, typecheck or `pnpm dev`.
 *
 * It names the asset folder (`/_astro/<BUILD_ID>/`), which browsers keep for
 * a year. So it moves only when those files can: a commit id would make every
 * returning buyer download them all again after a deploy that changed none.
 * Bundled apps and themes count too: they are compiled into
 * src/extensions/bundled/. An uploaded one has its own release hash (`/_x/`).
 */

import { fileURLToPath } from 'url';
import { dirname, join, relative } from 'path';
import { createHash } from 'crypto';
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';

const scriptFile = fileURLToPath(import.meta.url);
const storefrontRoot = join(dirname(scriptFile), '..');
const ignoredRelativePaths = new Set([
  'src/config/build-id.ts',
  '.astro',
  'dist',
  'node_modules',
]);

/** Tests ship nothing. */
const TEST_FILE = /\.test\.[a-z]+$|^__snapshots__$/;

function collectFiles(appRoot, dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    const relativePath = relative(appRoot, fullPath).replaceAll('\\', '/');

    if (ignoredRelativePaths.has(relativePath) || entry.name === '.DS_Store' || TEST_FILE.test(entry.name)) continue;
    if (entry.isDirectory()) {
      collectFiles(appRoot, fullPath, files);
      continue;
    }
    if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

/**
 * Workspace packages bundled into the storefront (`@scalius/shared`,
 * `@scalius/api-client`, ...) and the ones they depend on in turn: their
 * sources shape the rendered HTML too.
 */
function getWorkspaceDependencyDirs(appRoot, repoRoot) {
  const found = new Set();
  const visit = (root) => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })) {
      if (!name.startsWith('@scalius/') || !String(range).startsWith('workspace:')) continue;
      const dir = join(repoRoot, 'packages', name.slice('@scalius/'.length));
      if (found.has(dir)) continue;
      // A package this cannot find would change files without changing the id.
      if (!existsSync(join(dir, 'package.json'))) throw new Error(`Build ID: no sources for the workspace package ${name} at ${dir}`);
      found.add(dir);
      visit(dir);
    }
  };
  visit(appRoot);
  return [...found].sort();
}

export function sourceBuildId(appRoot = storefrontRoot) {
  const repoRoot = join(appRoot, '..', '..');
  const packages = getWorkspaceDependencyDirs(appRoot, repoRoot);
  const hash = createHash('sha256');
  const roots = [
    join(appRoot, 'src'),
    join(appRoot, 'public'),
    // They write and rename built files: surface-sheets.mjs's sheets have no hash of their own.
    join(appRoot, 'integrations'),
    ...packages.map((dir) => join(dir, 'src')),
  ];
  const files = [];

  for (const root of roots) {
    if (existsSync(root)) collectFiles(appRoot, root, files);
  }

  for (const file of [
    join(appRoot, 'astro.config.mjs'),
    join(appRoot, 'package.json'),
    join(appRoot, 'tsconfig.json'),
    join(appRoot, 'wrangler.jsonc'),
    join(repoRoot, 'pnpm-lock.yaml'),
    ...packages.map((dir) => join(dir, 'package.json')),
  ]) {
    if (existsSync(file) && statSync(file).isFile()) files.push(file);
  }

  for (const file of files.sort()) {
    hash.update(relative(repoRoot, file).replaceAll('\\', '/'));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }

  return `src-${hash.digest('hex').slice(0, 16)}`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === scriptFile) {
  const buildId = sourceBuildId();
  const outputFile = join(storefrontRoot, 'src/config/build-id.ts');
  mkdirSync(dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, `// Written by scripts/generate-build-id.js. Do not edit.
export const BUILD_ID = "${buildId}";
`);
  console.log(`Build ID ${buildId} written to ${outputFile}`);
}

/**
 * The Scalius Chat extension as a download from every dashboard: the build
 * packs apps/chrome-extension into one ZIP beside index.html, and `vite dev`
 * packs the current source on each request. The files sit at the ZIP's root, so
 * unzipping makes the one folder Chrome's "Load unpacked" takes.
 *
 * The extension is built into its own temporary folder, never read from
 * apps/chrome-extension/dist: that may be stale, or loaded in a browser.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeZip } from "./plugin-registry.mjs";

const EXTENSION_DIR = fileURLToPath(new URL("../apps/chrome-extension/", import.meta.url));

export async function packChatExtension() {
  const vite = join(dirname(createRequire(join(EXTENSION_DIR, "package.json")).resolve("vite/package.json")), "bin/vite.js");
  const outDir = mkdtempSync(join(tmpdir(), "scalius-chat-"));
  try {
    // Its own process: a dashboard dev server's NODE_ENV would build development React.
    await promisify(execFile)(process.execPath, [vite, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "warn"], {
      cwd: EXTENSION_DIR,
      env: { ...process.env, NODE_ENV: "production" },
    });
    const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [path.slice(outDir.length + 1).replaceAll("\\", "/"), readFileSync(path)]);
    return writeZip(files);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** Serves the packed extension at `path` (root-relative) from the dev server and the build. */
export function adminChatExtensionDownload(path) {
  return {
    name: "scalius:admin-chat-extension",
    configureServer(server) {
      server.middlewares.use(path, async (_request, response, next) => {
        try {
          const zip = await packChatExtension();
          response.setHeader("Content-Type", "application/zip");
          response.end(zip);
        } catch (error) {
          next(error);
        }
      });
    },
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: path.slice(1), source: await packChatExtension() });
    },
  };
}

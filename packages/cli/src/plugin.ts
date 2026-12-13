import { access, cp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { configDirectory } from "./config.js";
import type { Audience } from "./mcp-client.js";
import { bundledSkillsDirectory } from "./skill.js";
import type { Runtime } from "./types.js";
import { packageVersion } from "./version.js";

// The Scalius agent plugin: the skill suite plus the stdio MCP server, in
// the layout Claude Code and Codex both load (`.claude-plugin/plugin.json`,
// `.codex-plugin/plugin.json`, `.mcp.json`, `skills/`). The package root is
// itself the published plugin (its `.mcp.json` runs `npx scalius@<version>
// mcp`, the first-run fallback); `scalius init` materializes a per-user copy
// whose MCP entry runs an installed CLI of this version by its absolute path
// (no npx resolution on every agent start) with the paired profile.

export const PLUGIN_NAME = "scalius";
export const LOCAL_MARKETPLACE = "scalius-local";
export const MCP_SERVER_NAMES: Record<Audience, string> = { dashboard: "scalius", storefront: "scalius-storefront" };

export interface LaunchCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface McpServerEntry {
  audience: Audience;
  name: string;
  launch: LaunchCommand;
}

function packageRoot(): string {
  return fileURLToPath(new URL("..", import.meta.url));
}

/** Every executable named `name` on PATH, in PATH order. */
export async function executablesOnPath(runtime: Runtime, name: string): Promise<string[]> {
  const extensions = runtime.platform === "win32" ? [".cmd", ".exe", ""] : [""];
  const found: string[] = [];
  for (const directory of (runtime.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory, `${name}${extension}`);
      try {
        await access(candidate, constants.X_OK);
        found.push(candidate);
      } catch {
        // Not here.
      }
    }
  }
  return found;
}

/** A throwaway copy: npx, npm exec, pnpm dlx or a package cache, gone after the command (or never kept). */
export function isEphemeralScript(script: string): boolean {
  return /[\\/](?:_npx|\.npm|npm-cache|dlx-[^\\/]*|pnpm[\\/]dlx)[\\/]/.test(script);
}

/** A launch that resolves the package through npx on every start. */
export function launchesThroughNpx(command: string): boolean {
  return /^npx(?:\.cmd|\.exe)?$/i.test(basename(command));
}

/** `<root>/dist/cli.js` when `<root>` is the scalius package of this exact version. */
async function scaliusScriptIn(root: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    if (manifest.name !== "scalius" || manifest.version !== packageVersion()) return undefined;
    const script = await realpath(join(root, "dist", "cli.js"));
    return isEphemeralScript(script) ? undefined : script;
  } catch {
    return undefined;
  }
}

/**
 * The package root of a `scalius` command on PATH: a symlink's target package
 * (npm on macOS and Linux), or the package a shell or cmd shim names (pnpm,
 * npm on Windows), relative to the shim.
 */
async function packageRootOf(command: string): Promise<string | undefined> {
  const resolved = await realpath(command).catch(() => undefined);
  if (!resolved || isEphemeralScript(resolved)) return undefined;
  if (/\.[cm]?js$/.test(resolved)) return dirname(dirname(resolved));
  const shim = (await readFile(resolved, "utf8").catch(() => "")).slice(0, 8192);
  const named = /(?:\$basedir|%~?dp0%?)[\\/]((?:[^"'\s]*[\\/])?node_modules[\\/]scalius)[\\/]dist[\\/]cli\.js/.exec(shim);
  return named ? join(dirname(resolved), ...named[1]!.split(/[\\/]/)) : undefined;
}

/**
 * The absolute entry script of an installed scalius CLI of this version: the
 * running one unless it is a throwaway npx copy, else a global install on
 * PATH, else a project install (`node_modules/scalius`) above the working
 * directory. Undefined when only a throwaway copy exists (the npx fallback).
 */
export async function installedEntryScript(runtime: Runtime): Promise<string | undefined> {
  const running = runtime.entryScript;
  if (running && !isEphemeralScript(running) && existsSync(running)) return running;
  for (const command of await executablesOnPath(runtime, "scalius")) {
    const root = await packageRootOf(command);
    const script = root ? await scaliusScriptIn(root) : undefined;
    if (script) return script;
  }
  const cwd = runtime.cwd?.();
  for (let directory = cwd; directory; ) {
    const script = await scaliusScriptIn(join(directory, "node_modules", "scalius"));
    if (script) return script;
    const parent = dirname(directory);
    directory = parent === directory ? undefined : parent;
  }
  return undefined;
}

/**
 * How a harness starts the stdio bridge: Node with an installed CLI's
 * absolute script (no package resolution per start), or, only when no
 * install of this version exists, the pinned npx package as a first-run
 * fallback that `scalius doctor` flags.
 */
export async function launchCommand(runtime: Runtime, audience: Audience, profileName?: string): Promise<LaunchCommand> {
  const selection = [...(profileName ? ["--profile", profileName] : []), "mcp", ...(audience === "storefront" ? ["--surface", "storefront"] : [])];
  const configHome = runtime.env.SCALIUS_CONFIG_HOME?.trim();
  const env = configHome ? { env: { SCALIUS_CONFIG_HOME: configHome } } : {};
  const script = await installedEntryScript(runtime);
  if (script) return { command: process.execPath, args: [script, ...selection], ...env };
  return { command: "npx", args: ["-y", `scalius@${packageVersion()}`, ...selection], ...env };
}

export function mcpConfig(servers: readonly McpServerEntry[]): { mcpServers: Record<string, Record<string, unknown>> } {
  return {
    mcpServers: Object.fromEntries(servers.map((server) => [server.name, {
      command: server.launch.command,
      args: server.launch.args,
      ...(server.launch.env ? { env: server.launch.env } : {}),
    }])),
  };
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

/** The published manifests shipped in the package root. */
export async function publishedManifests(): Promise<{ claude: Record<string, unknown>; codex: Record<string, unknown>; marketplace: Record<string, unknown>; mcp: Record<string, unknown> }> {
  const root = packageRoot();
  const [claude, codex, marketplace, mcp] = await Promise.all([
    readJson(join(root, ".claude-plugin", "plugin.json")),
    readJson(join(root, ".codex-plugin", "plugin.json")),
    readJson(join(root, ".claude-plugin", "marketplace.json")),
    readJson(join(root, ".mcp.json")),
  ]);
  return { claude, codex, marketplace, mcp };
}

export function pluginBundleRoot(runtime: Runtime): string {
  return join(configDirectory(runtime), "agent-plugin");
}

/**
 * Writes the per-user plugin and its one-plugin local marketplace:
 * `<config>/agent-plugin/.claude-plugin/marketplace.json` and
 * `<config>/agent-plugin/scalius/{.claude-plugin,.codex-plugin,.mcp.json,skills}`.
 */
export async function materializePlugin(runtime: Runtime, servers: readonly McpServerEntry[]): Promise<{ root: string; pluginDir: string }> {
  const root = pluginBundleRoot(runtime);
  const { claude, codex, marketplace } = await publishedManifests();
  const version = packageVersion();
  const stage = join(root, `.stage-${randomUUID()}`);
  await mkdir(join(stage, ".claude-plugin"), { recursive: true, mode: 0o700 });
  await mkdir(join(stage, ".codex-plugin"), { recursive: true, mode: 0o700 });
  await cp(bundledSkillsDirectory(), join(stage, "skills"), { recursive: true });
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(join(stage, ".claude-plugin", "plugin.json"), json({ ...claude, version }));
  await writeFile(join(stage, ".codex-plugin", "plugin.json"), json({ ...codex, version }));
  await writeFile(join(stage, ".mcp.json"), json(mcpConfig(servers)), { mode: 0o600 });
  const pluginDir = join(root, PLUGIN_NAME);
  await rm(pluginDir, { recursive: true, force: true });
  await rename(stage, pluginDir);
  const entry = (Array.isArray(marketplace.plugins) ? marketplace.plugins[0] : {}) as Record<string, unknown>;
  await mkdir(join(root, ".claude-plugin"), { recursive: true, mode: 0o700 });
  await writeFile(join(root, ".claude-plugin", "marketplace.json"), json({
    ...marketplace,
    name: LOCAL_MARKETPLACE,
    plugins: [{ ...entry, name: PLUGIN_NAME, source: `./${PLUGIN_NAME}`, version }],
  }));
  return { root, pluginDir };
}

#!/usr/bin/env node
/**
 * The type-aware lint (.oxlintrc.typed.json), one area after another. The whole repository at once
 * holds every program's types in memory, about 8 GB: more than GitHub's machine has, which then kills
 * the run without a word. The areas are read from the files in git, so a new folder is in one of them.
 */
import { execFileSync, spawnSync } from "node:child_process";

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "--", "*.ts", "*.tsx", "*.mts", "*.js", "*.jsx", "*.mjs"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter(Boolean);
const areas = new Map();
for (const file of files) {
  const [top, name] = file.split("/");
  const area = top === "apps" || (top === "packages" && name === "core") ? `${top}/${name}` : top === "packages" ? "packages" : "rest";
  areas.set(area, (areas.get(area) ?? new Set()).add(file.includes("/") ? (top === "packages" ? `${top}/${name}` : area === "rest" ? top : area) : file));
}
let failed = false;
for (const paths of areas.values()) {
  const run = spawnSync("oxlint", ["-c", ".oxlintrc.typed.json", ...paths], { stdio: "inherit", env: { GOMEMLIMIT: "4GiB", ...process.env } });
  if (run.error) throw run.error;
  failed ||= run.status !== 0;
}
process.exit(failed ? 1 : 0);

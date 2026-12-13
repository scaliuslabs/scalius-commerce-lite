// Run by scripts/test-read-recorder.test.mjs: a read with fs, a listing, a package
// load and a child's read, each of which must reach this file's dependency record.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import YAML from "yaml";

it("reads", () => {
  expect(readFileSync(new URL("./data.txt", import.meta.url), "utf8")).toContain("fixture");
  expect(readdirSync(fileURLToPath(new URL(".", import.meta.url)))).toContain("data.txt");
  expect(YAML.parse("a: 1")).toEqual({ a: 1 });
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", fileURLToPath(new URL("./child.txt", import.meta.url))], { encoding: "utf8" });
  expect(child.stdout).toContain("child");
});

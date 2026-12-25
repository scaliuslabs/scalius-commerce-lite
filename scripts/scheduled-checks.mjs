#!/usr/bin/env node
/**
 * The scheduled GitHub workflows' last finished runs. Nobody watches a schedule, so one that went red
 * stayed red for eleven nights: `pnpm ci:local --release` runs this, and a release or deploy waits
 * until each is green. Read only.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** The workflow files that run on a schedule. */
export function scheduledWorkflows(directory = join(root, ".github/workflows")) {
  return readdirSync(directory).filter((file) => /^\s+schedule:/m.test(readFileSync(join(directory, file), "utf8")));
}

/** What stops a release: the workflow's last finished whole run (scheduled or by hand) did not succeed. */
export function redRun(workflow, runs) {
  const last = runs.find((run) => ["schedule", "workflow_dispatch"].includes(run.event) && run.status === "completed" && run.conclusion !== "cancelled");
  if (!last || last.conclusion === "success") return null;
  return `${workflow}: ${last.conclusion} on ${last.createdAt.slice(0, 10)} at ${last.headSha.slice(0, 10)}, ${last.url}`;
}

if (import.meta.main) {
  const red = scheduledWorkflows().map((workflow) => redRun(workflow, JSON.parse(execFileSync("gh", ["run", "list", "--workflow", workflow, "--branch", "mono-repo", "--limit", "50", "--json", "event,status,conclusion,createdAt,headSha,url"], { cwd: root, encoding: "utf8" })))).filter(Boolean);
  if (red.length > 0) {
    console.error(`${red.join("\n")}\nRead it (gh run view <id> --log-failed), fix it, push, then \`gh workflow run <file>\`.`);
    process.exit(1);
  }
  console.log("Every scheduled workflow's last run is green.");
}

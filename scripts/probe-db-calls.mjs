#!/usr/bin/env node
// How many D1 calls one Worker run really gets on an account, before `DATABASE_FACTS.d1` (packages/shared/src/capacity.ts)
// is raised to what Cloudflare publishes: 1,000 on an account without a paid subscription, 10,000 on one with it.
//
//   node scripts/probe-db-calls.mjs --account <id>         prints what it would do
//   node scripts/probe-db-calls.mjs --account <id> --yes   does it
//
// It creates an empty D1 database and a Worker with random names, asks the Worker for more and more `SELECT 1` calls in
// one run until one is refused, prints the counts and deletes both. It reads no table and touches nothing else on the
// account. Run it once on an account of each kind.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const WRANGLER = resolve(import.meta.dirname, "../apps/api/node_modules/.bin/wrangler");
/** Each edge a published or suspected limit has, and one past it. */
const STEPS = [50, 51, 200, 1_000, 1_001, 5_000, 10_000, 10_001];

/** The Worker: `/<key>/<calls>` makes that many calls, six at a time, and says how many were answered. */
export const PROBE_WORKER = `export default {
  async fetch(request, env) {
    const [, key, calls] = new URL(request.url).pathname.split("/");
    if (key !== env.KEY) return new Response(null, { status: 404 });
    let answered = 0, left = Number(calls), error = null;
    const lane = async () => {
      while (left > 0 && error === null) {
        left -= 1;
        try { await env.DB.prepare("SELECT 1").run(); answered += 1; } catch (thrown) { error = String(thrown?.message ?? thrown); }
      }
    };
    await Promise.all(Array.from({ length: 6 }, lane));
    return Response.json({ answered, error });
  },
};
`;

/** Asks for each step until one is refused. `ask(calls)` returns `{ answered, error }`, or `{ status }` when the run was ended. */
export async function countCalls(ask, log = () => {}) {
  let proven = 0;
  for (const calls of STEPS) {
    const { answered, error, status } = await ask(calls);
    if (status !== undefined) return { proven, stopped: `a run of ${calls} was ended with HTTP ${status} (1102 is the CPU limit, not the call limit)` };
    log(`${calls} asked, ${answered} answered${error ? `: ${error}` : ""}`);
    if (error !== null) return { proven: Math.max(proven, answered), stopped: error };
    proven = calls;
  }
  return { proven, stopped: null };
}

async function main() {
  const { values } = parseArgs({ options: { account: { type: "string" }, yes: { type: "boolean" } } });
  if (!values.account) throw new Error("--account <id> is required: the account whose limit you want to know.");
  const name = `scalius-probe-${randomBytes(4).toString("hex")}`;
  console.log(`Account ${values.account}: create the D1 database and Worker ${name}, make at most ${STEPS.reduce((sum, step) => sum + step, 0).toLocaleString("en-US")} "SELECT 1" calls in ${STEPS.length} runs, delete both.`);
  if (!values.yes) return console.log("Nothing done. Add --yes to run it.");

  const directory = mkdtempSync(join(tmpdir(), "scalius-probe-"));
  const wrangler = (...args) => execFileSync(WRANGLER, args, { cwd: directory, encoding: "utf8", env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: values.account }, stdio: ["ignore", "pipe", "inherit"] });
  const made = [];
  try {
    const key = randomBytes(16).toString("hex");
    const id = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(wrangler("d1", "create", name))?.[0];
    made.push(["d1", "delete", name, "--skip-confirmation"]);
    if (!id) throw new Error("Wrangler printed no database id.");
    writeFileSync(join(directory, "worker.mjs"), PROBE_WORKER);
    writeFileSync(join(directory, "wrangler.json"), JSON.stringify({
      name, main: "worker.mjs", compatibility_date: "2026-07-30", workers_dev: true, vars: { KEY: key },
      d1_databases: [{ binding: "DB", database_name: name, database_id: id }],
    }));
    made.unshift(["delete", name, "--force"]);
    const url = /https:\/\/\S+\.workers\.dev/.exec(wrangler("deploy"))?.[0];
    if (!url) throw new Error("Wrangler printed no workers.dev address; the account needs a workers.dev subdomain.");
    const ask = async (calls) => {
      // A new address takes a few seconds to answer.
      for (let attempt = 0; ; attempt += 1) {
        const response = await fetch(`${url}/${key}/${calls}`).catch(() => null);
        if (response?.ok) return response.json();
        if (calls !== STEPS[0] || attempt === 20) return { status: response?.status ?? 0 };
        await new Promise((done) => setTimeout(done, 3_000));
      }
    };
    const { proven, stopped } = await countCalls(ask, console.log);
    console.log(`One run made ${proven.toLocaleString("en-US")} database calls. ${stopped ? `It stopped because: ${stopped}` : "Nothing was refused."}`);
  } finally {
    for (const args of made) {
      try {
        wrangler(...args);
      } catch {
        console.error(`✗ Not deleted; run: CLOUDFLARE_ACCOUNT_ID=${values.account} wrangler ${args.join(" ")}`);
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  });
}

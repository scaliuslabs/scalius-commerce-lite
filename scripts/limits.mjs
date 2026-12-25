#!/usr/bin/env node
// Every limit of a store: its value, where it comes from and what it means (docs/HOSTING.md).
//
//   pnpm limits                                  the small capacity (add --capacity standard|large)
//   pnpm limits --database-provider postgres     with another database than D1 (turso, postgres); --host names another host
//   pnpm limits lists                            only names containing "lists"
//   pnpm limits --facts                          what the host and the database allow, with sources
//   pnpm limits --set lists.countCap=5000        with a store's own values, checked against those facts
//   pnpm limits --file shop.limits.json          the same from a file of names and values
//   pnpm limits --file shop.limits.json --value  only the checked value, to pipe into `wrangler secret put SCALIUS_LIMITS`
//   pnpm limits --json                           the table as JSON
//
// It reads and prints; it never changes a store. A value the store cannot carry prints its reason and exits 1.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { DATABASE_FACT_NOTES, DATABASE_FACTS, HOST_FACT_NOTES, costsOn, factMeans, factsOf, parseOwnLimits, resolveLimits } from "../packages/shared/src/capacity.ts";
import { resolveCapacity, resolveHostName } from "./capacity.mjs";

const show = (value) => (value === Number.POSITIVE_INFINITY ? "unlimited" : typeof value === "number" ? value.toLocaleString("en-US", { maximumFractionDigits: 3 }) : String(value));

/** `name=value` as a limit takes it: a number, true, false or "unlimited". */
export function parseSetting(text) {
  const [, name, value] = /^([\w.]+)=(.+)$/.exec(text) ?? [];
  if (!name) throw new Error(`--set takes name=value, got ${JSON.stringify(text)}.`);
  if (value === "true" || value === "false") return [name, value === "true"];
  const number = Number(value.replaceAll("_", ""));
  return [name, Number.isNaN(number) ? value : number];
}

/** One sentence: what decided the value. */
function reason({ spec, origin }, facts) {
  if (origin === "store") return "your own value";
  if (origin === "host") return "the host's daily requests decide it";
  if (origin === "floor") return "the least it can be";
  if (origin === "ceiling") return spec.ceilingWhy || "nothing sets a limit";
  const [kept, each] = costsOn(spec, facts)[origin] ?? [];
  const pays = factMeans(origin);
  return each === undefined ? `${pays}: too few to run everything at once` : `${pays}: ${show(kept)} kept for other work, ${show(each)} each`;
}

function renderLimits(rows, facts) {
  const name = Math.max(...rows.map((row) => row.name.length));
  const value = Math.max(...rows.map((row) => show(row.value).length));
  return rows.map((row) => `${row.name.padEnd(name)}  ${show(row.value).padStart(value)}  ${row.spec.means}\n${" ".repeat(name + value + 4)}why: ${reason(row, facts)}. ${row.spec.from.startsWith("Estimate") ? "" : "Source: "}${row.spec.from}`).join("\n");
}

function renderFacts(facts, database) {
  const notes = { ...HOST_FACT_NOTES, ...DATABASE_FACT_NOTES[database] };
  return Object.entries(facts).map(([name, value]) => `${name.padEnd(24)} ${show(value ?? "none").padStart(18)}  ${notes[name].means} (${notes[name].source}, checked ${notes[name].checked})`).join("\n");
}

export function main(argv, log = console.log, warn = console.error) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { capacity: { type: "string" }, host: { type: "string" }, "database-provider": { type: "string", default: "d1" }, file: { type: "string" }, set: { type: "string", multiple: true, default: [] }, facts: { type: "boolean" }, json: { type: "boolean" }, value: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((line) => line.startsWith("//")).map((line) => line.slice(3)).join("\n"));
    return 0;
  }
  const capacity = resolveCapacity({ args: values.capacity === undefined ? [] : ["--capacity", values.capacity] });
  const host = resolveHostName({ args: values.host === undefined ? [] : ["--host", values.host] });
  const database = values["database-provider"];
  if (!Object.hasOwn(DATABASE_FACTS, database)) throw new Error(`--database-provider must be one of ${Object.keys(DATABASE_FACTS).join(", ")}, got ${JSON.stringify(database)}.`);
  const facts = factsOf(capacity, database, host);
  const title = `Host: ${host}, ${capacity}. Database: ${database}`;
  const own = { ...(values.file ? parseOwnLimits(readFileSync(values.file, "utf8")) : {}), ...Object.fromEntries(values.set.map(parseSetting)) };
  const { limits, rows, refused } = resolveLimits(capacity, facts, own);
  for (const { name, reason: why } of refused) warn(`✗ ${name} ${why}.`);
  if (values.value) {
    if (refused.length === 0) log(JSON.stringify(own));
  } else if (values.json) log(JSON.stringify({ host, database, capacity, facts, limits, refused }, (_key, value) => (value === Number.POSITIVE_INFINITY ? "unlimited" : value), 2));
  else if (values.facts) log(`${title}\n\n${renderFacts(facts, database)}`);
  else {
    const shown = rows.filter((row) => positionals.length === 0 || positionals.some((part) => row.name.includes(part)));
    log(shown.length === 0 ? `No limit's name contains ${positionals.join(" or ")}.` : `${title}\n\n${renderLimits(shown, facts)}`);
  }
  return refused.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  }
}

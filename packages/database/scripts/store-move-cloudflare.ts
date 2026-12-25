/**
 * `pnpm store:move`: moves a store on Cloudflare from D1 to PostgreSQL (docs/DATABASE-PORTABILITY.md).
 *
 *   POSTGRES_DATABASE_URL=postgresql://… pnpm store:move --api-url https://api.example.com          says what it would do
 *   … --yes       moves the store; the same command again goes on where a stopped one was
 *   … --status    says where a move stands
 *   … --cancel    opens the shop on D1 again
 *   … --json      every step as one line of JSON
 *
 * The address of PostgreSQL comes from the environment alone and reaches the API as a secret: it is never an
 * argument, never printed and in no file.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { currencyExponent } from "@scalius/shared/currency-policy";

import { cancelMove, type MoveEvent, type MoveFacts, type MoveNumbers, type MoveOptions, type MovePlan, type MoveReceipt, moveStore, planMove, readMove, type Row, type StoreHost, StoreMoveError } from "./store-move";

const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../apps/api");
const FREEZE = "DATABASE_MIGRATION_FREEZE";
const FROZEN_CODE = "database_migration_in_progress";

export interface CloudflareStore {
  apiUrl: string;
  account?: string;
  wranglerConfig?: string;
  wranglerEntry?: string;
}

/** A store on Cloudflare, reached with Wrangler's own login and the API's public answers. */
export function cloudflareHost(store: CloudflareStore): StoreHost {
  const entry = store.wranglerEntry ?? join(apiDir, "node_modules/wrangler/bin/wrangler.js");
  const config = store.wranglerConfig ?? join(apiDir, "wrangler.jsonc");
  const { POSTGRES_DATABASE_URL: _address, ...environment } = process.env;
  const env = { ...environment, ...(store.account ? { CLOUDFLARE_ACCOUNT_ID: store.account } : {}) };

  const once = (args: readonly string[], input?: string) => new Promise<string>((done, fail) => {
    const child = spawn(process.execPath, [entry, ...args, "--config", config], { cwd: apiDir, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
    child.stdin.on("error", () => undefined).end(input ?? "");
    child.once("error", fail);
    child.once("close", (code) => (code === 0 ? done(out) : fail(new Error(`wrangler ${args.slice(0, 2).join(" ")} failed: ${(err.trim() || out.trim()).slice(-600)}`))));
  });
  /** Everything asked of Cloudflare here may be asked twice, so one lost answer does not end a move. */
  const wrangler = async (args: readonly string[], input?: string): Promise<string> => {
    for (let attempt = 1; ; attempt += 1) {
      try { return await once(args, input); } catch (error) { if (attempt === 3) throw error; }
      await new Promise((done) => setTimeout(done, attempt * 1_000));
    }
  };
  const execute = async (sql: string) => {
    const answer = JSON.parse(await wrangler(["d1", "execute", "DB", "--remote", "--json", "--command", sql])) as Array<{ success?: boolean; results?: Row[]; meta?: { size_after?: number } }>;
    if (!Array.isArray(answer) || answer.some(({ success, results }) => success !== true || !Array.isArray(results))) throw new Error("D1 did not answer a read.");
    return answer;
  };
  interface Answer { success?: boolean; code?: string; data?: { database?: { provider?: string } } }
  const ask = async (path: string): Promise<{ status: number; body: Answer | null } | null> => {
    try {
      const response = await fetch(new URL(`/api/v1/${path}`, store.apiUrl), { headers: { Accept: "application/json", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(20_000) });
      return { status: response.status, body: await response.json().catch(() => null) as Answer | null };
    } catch {
      return null;
    }
  };
  const setSecrets = (values: Record<string, string | null>) => wrangler(["secret", "bulk"], JSON.stringify(values));
  const secretNames = async () => new Set((JSON.parse(await wrangler(["secret", "list", "--format", "json"])) as Array<{ name: string }>).map(({ name }) => name));
  const closed = async () => {
    const answer = await ask("platform");
    return typeof answer?.body?.success === "boolean" ? answer.status === 503 && answer.body.code === FROZEN_CODE : null;
  };

  return {
    source: `D1, the database of ${new URL(store.apiUrl).host}`,
    async problems() {
      const problems: string[] = [];
      if (spawnSync(process.env.SQLITE3_BIN ?? "sqlite3", ["-version"]).status !== 0) problems.push("The program sqlite3 is not on this computer. Install it, or name it in SQLITE3_BIN.");
      if (/"(DATABASE_PROVIDER|POSTGRES_DATABASE_URL|DATABASE_MIGRATION_FREEZE)"\s*:/.test(readFileSync(config, "utf8"))) problems.push(`${config} sets the database in its vars. Remove those lines and deploy once: the move sets them as secrets.`);
      const [deployments, versions] = (await Promise.all([wrangler(["deployments", "list", "--json"]), wrangler(["versions", "list", "--json"])])).map((text) => JSON.parse(text)) as [
        Array<{ created_on: string; versions?: Array<{ version_id: string; percentage: number }> }>, Array<{ id: string; metadata?: { created_on?: string } }>];
      const newest = <T>(list: T[], at: (item: T) => string) => [...list].sort((left, right) => at(left).localeCompare(at(right))).at(-1);
      const serving = newest(deployments, ({ created_on }) => created_on)?.versions?.find(({ percentage }) => percentage === 100)?.version_id;
      const latest = newest(versions, ({ metadata }) => metadata?.created_on ?? "")?.id;
      if (!serving || serving !== latest) problems.push("The newest version of the API Worker is not the one that serves everybody (a rollback or a gradual deploy). Deploy the API once, then move.");
      return problems;
    },
    async query(statements) {
      const answers = await execute(statements.join(";\n"));
      if (answers.length !== statements.length) throw new Error(`D1 answered ${answers.length} of ${statements.length} reads.`);
      return answers.map(({ results }) => results!);
    },
    bytes: async () => Number((await execute("SELECT 1 AS one"))[0]!.meta?.size_after ?? 0),
    applyFile: async (path) => { await wrangler(["d1", "execute", "DB", "--remote", "--yes", "--file", path]); },
    exportTables: async (tables, path) => {
      await wrangler(["d1", "export", "DB", "--remote", "--skip-confirmation", "--output", path, ...tables.flatMap((table) => ["--table", table])]);
    },
    provider: async () => (await ask("meta"))?.body?.data?.database?.provider ?? null,
    closed,
    ready: async () => (await ask("readyz"))?.status === 200,
    setClosed: async (close) => { await setSecrets({ [FREEZE]: close ? "1" : null }); },
    async setPostgres(databaseUrl) {
      if (databaseUrl) await setSecrets({ DATABASE_PROVIDER: "postgres", POSTGRES_DATABASE_URL: databaseUrl });
      else if ((await secretNames()).has("POSTGRES_DATABASE_URL")) await setSecrets({ DATABASE_PROVIDER: "d1", POSTGRES_DATABASE_URL: null });
    },
    async timeReads() {
      const times: Record<string, number> = {};
      if (await closed() !== false) return times;
      for (const [name, path] of [["product list", "products?limit=24"], ["product feed", "products/feed"]] as const) {
        const started = performance.now();
        const answer = await ask(path);
        if (answer && answer.status < 400) times[name] = Math.round(performance.now() - started);
      }
      return times;
    },
  };
}

// ── Words ────────────────────────────────────────────────────────────────────

const whole = (value: number) => value.toLocaleString("en");
const megabytes = (bytes: number) => `${whole(Math.max(1, Math.round(bytes / 1e6)))} MB`;
const duration = (seconds: number) => (seconds < 90 ? `${Math.round(seconds)} seconds` : `${Math.ceil(seconds / 60)} minutes`);
const money = (minor: number, currency: string) => {
  const digits = currencyExponent(currency);
  return `${currency} ${(minor / 10 ** digits).toLocaleString("en", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

export function describeNumbers(numbers: MoveNumbers): string[] {
  const payments = numbers.payments.map(({ currency, count, amountMinor }) => `${whole(count)} payments of ${money(amountMinor, currency)}`).join(", ") || "no payments";
  return [`${whole(numbers.orders)} orders`, payments, `${whole(numbers.itemsInStock)} items in stock`, `${whole(numbers.customers)} customers`];
}

export function describePlan(plan: MovePlan): string {
  const closed = Object.values(plan.closedSeconds).reduce((sum, seconds) => sum + seconds, 0);
  return [
    `This moves the shop's data from ${plan.source}, to the PostgreSQL database "${plan.target.database}" on ${plan.target.host}${plan.target.serverVersion ? ` (version ${plan.target.serverVersion})` : ""}.`,
    `It holds ${whole(plan.rows)} rows in ${whole(plan.tables)} tables, ${megabytes(plan.bytes)}.${plan.numbers ? ` Among them: ${describeNumbers(plan.numbers).join(", ")}.` : ""}`,
    "",
    "What happens: the shop closes, everything is copied, every row is compared on both sides, the shop opens on PostgreSQL.",
    "If anything fails before it opens there, it opens on D1 as before and nothing is lost. Afterwards there is no way back.",
    `Ordering and the dashboard are closed for about ${duration(closed)}. Buyers see most pages meanwhile, with a sentence that ordering is paused.`,
    ...Object.entries(plan.closedSeconds).map(([part, seconds]) => `  ${part}: about ${duration(seconds)}`),
    "",
    `What it costs: Cloudflare counts about ${whole(plan.rows * 6)} rows read, once. The new database needs about ${megabytes(plan.targetBytes)}, and its provider bills it every hour of the month: the shop asks it something every minute, so it never sleeps. D1 stays as it was, closed, until you delete it.`,
    `What it needs: ${megabytes(plan.diskBytes)} free on this computer, which must stay on and connected until the end.`,
    ...plan.notes.map((note) => `Note: ${note}`),
    "",
    ...(plan.problems.length > 0
      ? ["It cannot move yet:", ...plan.problems.map((problem) => `  ${problem}`), "Nothing was changed."]
      : ["Everything can move. Nothing was changed. To move the shop now, run the same command with --yes."]),
  ].join("\n");
}

export function describeReceipt(receipt: MoveReceipt): string {
  const closed = receipt.openedAt ? (Date.parse(receipt.openedAt) - Date.parse(receipt.closedAt)) / 1_000 : 0;
  const reads = Object.entries(receipt.reads.after).map(([name, took]) => `${name} ${whole(took)} ms${receipt.reads.before[name] ? ` (on D1 ${whole(receipt.reads.before[name]!)} ms)` : ""}`);
  return [
    `Moved. The shop is open on PostgreSQL. It was closed for ${duration(closed)}.`,
    `The same before and after: ${describeNumbers(receipt.after).join(", ")}.`,
    `All ${whole(receipt.tables.length)} tables were compared: ${whole(receipt.rows)} rows, identical.`,
    ...(reads.length > 0 ? [`First answers: ${reads.join(", ")}.`] : []),
    ...receipt.warnings.map((warning) => `Look at this: ${warning}`),
    "",
    "Now deploy once as you always do, with two options more, so the API runs beside its new database (keep them for every later deploy):",
    `  pnpm run deploy <your usual options> --database-provider postgres --database-target-host ${receipt.target.host}`,
    "The old D1 database is closed and complete. Nothing reads it any more: keep it as long as you want to be able to look something up.",
  ].join("\n");
}

const STEP_WORDS = {
  check: "Looking at both sides. The shop sells on.", close: "Closing the shop.", copy: "Copying. The shop is closed.",
  compare: "Comparing every row on both sides.", switch: "Pointing the shop at PostgreSQL. It is still closed.", open: "Opening the shop on PostgreSQL.",
} as const;

export function describeEvent(event: MoveEvent): string | null {
  if (event.type === "step") return event.state === "begin" ? STEP_WORDS[event.step] : null;
  if (event.type === "part") return event.state === "end" ? `  ${event.part}: ${(event.milliseconds! / 1_000).toFixed(1)} s` : null;
  if (event.type === "back") return "It failed. Opening the shop on D1 again.";
  return null;
}

/** Where a move stands and what the next command does. */
export function describeFacts({ provider, closed, fence, target }: MoveFacts): string {
  if (target.move?.openedAt) return closed ? "The shop has moved to PostgreSQL but is still closed. Run the command with --yes: it opens it." : "The shop has moved and is open on PostgreSQL.";
  if (closed && (fence.names.length > 0 || target.move)) return "A move is under way or was cut off, and the shop is closed. If no store:move runs any more: --yes goes on where it was, --cancel opens the shop on D1.";
  if (closed) return "The shop is closed, and not by a move.";
  if (fence.names.length > 0) return "The shop answers from D1, but D1 still refuses every order: a move was cut off. --yes goes on, --cancel opens the shop.";
  if (provider === null || closed === null) return "The shop's API did not answer.";
  return `No move is under way. The shop is open on ${provider === "d1" ? "D1" : provider}.`;
}

// ── The command ──────────────────────────────────────────────────────────────

const USAGE = "Usage: POSTGRES_DATABASE_URL=… pnpm store:move --api-url <the API's address> [--account <Cloudflare account id>] [--yes | --status | --cancel] [--json] [--state <folder>] [--wrangler-config <file>]";

export function parseMoveArguments(argv: readonly string[]): { values: Map<string, string>; flags: Set<string> } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const given = argv.flatMap((argument) => (/^--[a-z-]+=/.test(argument) ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)] : [argument]));
  for (let index = 0; index < given.length; index += 1) {
    const argument = given[index]!;
    if (argument === "--") continue;
    if (values.has(argument) || flags.has(argument)) throw new Error(`${argument} is given twice.\n${USAGE}`);
    if (["--yes", "--status", "--cancel", "--json"].includes(argument)) flags.add(argument);
    else if (["--api-url", "--account", "--state", "--wrangler-config"].includes(argument) && given[index + 1] && !given[index + 1]!.startsWith("--")) values.set(argument, given[++index]!);
    else throw new Error(`${JSON.stringify(argument)} is unknown or lacks its value.\n${USAGE}`);
  }
  if (["--yes", "--status", "--cancel"].filter((flag) => flags.has(flag)).length > 1) throw new Error(`Give one of --yes, --status and --cancel.\n${USAGE}`);
  if (!values.has("--api-url")) throw new Error(`--api-url is missing.\n${USAGE}`);
  return { values, flags };
}

/** Takes the database's address and password out of whatever another program put into its words. */
export function withoutSecrets(text: string, databaseUrl: string): string {
  let secrets = [databaseUrl];
  try {
    const { password } = new URL(databaseUrl);
    secrets = [databaseUrl, password, decodeURIComponent(password)];
  } catch { /* Not an address: only the whole of it is a secret. */ }
  return secrets.filter((secret) => secret.length > 3).reduce((words, secret) => words.replaceAll(secret, "***").replaceAll(JSON.stringify(secret).slice(1, -1), "***"), text);
}

/** Exit codes: 0 done, 1 not done and the shop is open, 2 the shop is closed or a person must look. */
export async function main(argv: readonly string[], test: Partial<MoveOptions & CloudflareStore> = {}): Promise<number> {
  const databaseUrl = process.env.POSTGRES_DATABASE_URL?.trim() ?? "";
  const json = argv.includes("--json");
  const write = (stream: NodeJS.WriteStream, line: string) => stream.write(`${withoutSecrets(line, databaseUrl)}\n`);
  const say = (words: string, value: object) => write(process.stdout, json ? JSON.stringify(value) : words);
  const stop = new AbortController();
  // The first Ctrl-C goes back to D1; a second one kills, and the next run goes on.
  const interrupted = () => stop.abort(new Error("It was interrupted."));
  process.once("SIGINT", interrupted).once("SIGTERM", interrupted);
  try {
    const { values, flags } = parseMoveArguments(argv);
    const from = process.env.INIT_CWD ?? process.cwd();
    const apiUrl = new URL(values.get("--api-url")!).origin;
    const wranglerConfig = values.has("--wrangler-config") ? resolve(from, values.get("--wrangler-config")!) : undefined;
    if (!databaseUrl) throw new Error("POSTGRES_DATABASE_URL is missing: put the address of the new, empty PostgreSQL database into this shell (the direct one, not a pooler's).");
    const host = cloudflareHost({ apiUrl, account: values.get("--account"), wranglerConfig, ...test });
    const options: MoveOptions = {
      databaseUrl,
      // Outside every checkout: it holds the store's customers while a move runs.
      stateDir: values.has("--state") ? resolve(from, values.get("--state")!) : join(homedir(), ".scalius", "store-moves", new URL(apiUrl).hostname),
      sqliteBinary: process.env.SQLITE3_BIN,
      signal: stop.signal,
      onEvent: (event) => {
        const words = describeEvent(event);
        if (json || words) say(words ?? "", event);
      },
      ...test,
    };
    if (flags.has("--status")) {
      const facts = await readMove(host, databaseUrl);
      const { tables: _tables, fence, ...rest } = facts;
      say(describeFacts(facts), { type: "status", ...rest, d1Closed: fence.id, words: describeFacts(facts) });
    } else if (flags.has("--cancel")) {
      await cancelMove(host, options);
      say("Cancelled. The shop is open on D1 as before.", { type: "cancelled" });
    } else if (flags.has("--yes")) {
      const receipt = await moveStore(host, options);
      say(receipt ? describeReceipt(receipt) : "The shop has moved and is open on PostgreSQL. The receipt is on the computer that moved it.", { type: "moved", receipt });
    } else {
      const plan = await planMove(host, options);
      say(describePlan(plan), { type: "plan", ...plan });
      return plan.problems.length > 0 ? 1 : 0;
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const shop = error instanceof StoreMoveError ? error.shop : null;
    if (json) say("", { type: "error", message, shop });
    else write(process.stderr, message);
    return shop === "closed" || shop === "unknown" ? 2 : 1;
  } finally {
    process.off("SIGINT", interrupted).off("SIGTERM", interrupted);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));

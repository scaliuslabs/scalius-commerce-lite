// The two lists that follow from the migration files: Drizzle Kit's journal
// and the ledger every release expects (`src/schema-migrations.gen.ts`, bundled
// into the Workers, which cannot read files). `pnpm regen` rebuilds both, so
// two branches that each added a migration never merge them by hand.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const FIRST_PROVIDER_NEUTRAL_MIGRATION = 50;
export const STATEMENT_BREAKPOINT = "--> statement-breakpoint";
export const JOURNAL = "migrations/meta/_journal.json";
export const LEDGER_MODULE = "src/schema-migrations.gen.ts";

export const databaseRoot = resolve(import.meta.dirname, "..");

export function migrationFiles(root, directory = "migrations") {
  return readdirSync(join(root, directory)).filter((file) => /^\d{4}_.+\.sql$/.test(file)).sort();
}

export function splitStatements(sql) {
  return sql.split(STATEMENT_BREAKPOINT).map((statement) => statement.trim()).filter(Boolean);
}

/** The digest a migration records of itself: its SQLite statements without the last, the ledger insert. */
export function sourceSha256(statements) {
  return createHash("sha256").update(`${statements.slice(0, -1).join(`\n${STATEMENT_BREAKPOINT}\n`)}\n`).digest("hex");
}

export function ledgerInsert(name, digest) {
  return `INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (${Number(name.slice(0, 4))}, '${name}', '${digest}');`;
}

/** The journal of these files. A known migration keeps its time; `when` orders nothing here, so a new one takes the next. */
function renderJournal(root) {
  // Read as text: after a merge without the driver it may hold both sides.
  const times = new Map([...readFileSync(join(root, JOURNAL), "utf8").matchAll(/"when": (\d+),\s*"tag": "([^"]+)"/g)].map(([, when, tag]) => [tag, Number(when)]));
  let last = 0;
  const entries = migrationFiles(root).map((file) => {
    const tag = file.replace(/\.sql$/, "");
    last = times.get(tag) ?? last + 1;
    return { idx: Number(tag.slice(0, 4)), version: "6", when: last, tag, breakpoints: true };
  });
  return JSON.stringify({ version: "7", dialect: "sqlite", entries }, null, 2);
}

function renderLedgerModule(root) {
  const rows = migrationFiles(root).filter((file) => Number(file.slice(0, 4)) >= FIRST_PROVIDER_NEUTRAL_MIGRATION).map((file) => {
    const digest = sourceSha256(splitStatements(readFileSync(join(root, "migrations", file), "utf8")));
    return `  { version: ${Number(file.slice(0, 4))}, name: "${file.replace(/\.sql$/, "")}", sourceSha256: "${digest}" },\n`;
  });
  return `// Generated from migrations/*.sql by scripts/migration-index.mjs (\`pnpm regen\`). Do not edit.\nexport const SCHEMA_MIGRATIONS = [\n${rows.join("")}] as const;\n`;
}

/** Each derived file with what it should hold. */
export function migrationIndex(root) {
  return [[JOURNAL, renderJournal(root)], [LEDGER_MODULE, renderLedgerModule(root)]];
}

export function writeMigrationIndex(root) {
  for (const [file, content] of migrationIndex(root)) writeFileSync(join(root, file), content);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) writeMigrationIndex(databaseRoot);

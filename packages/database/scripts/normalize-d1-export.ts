// Turns a fenced D1 export (`export:d1-portable`) into the one standalone
// canonical SQLite file `migrate:sqlite-to-postgres` reads.
//
//   normalize:d1-export --export-bundle <dir> --out <canonical.sqlite3>
//
// Rows of retired tables go to `<out>.retired.sqlite3`, when there are any.
import { access, chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { verifyD1PortableExportBundle } from "./export-d1-portable";
import { type D1NormalizationReceipt, normalizeD1ExportToTursoDatabase } from "./normalize-d1-export-core";

export interface NormalizeD1ExportBundleOptions {
  exportBundle: string;
  output: string;
  sqliteBinary: string;
}

function parseArguments(argv: readonly string[]): NormalizeD1ExportBundleOptions {
  let exportBundle: string | undefined;
  let output: string | undefined;
  let sqliteBinary = process.env.SQLITE3_BIN?.trim() || "sqlite3";
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--export-bundle") exportBundle = argv[++index];
    else if (argument === "--out") output = argv[++index];
    else if (argument === "--sqlite-binary") sqliteBinary = argv[++index] ?? "";
    else throw new Error(`Unknown argument ${JSON.stringify(argument)}.`);
  }
  if (!exportBundle?.trim()) throw new Error("--export-bundle is required.");
  if (!output?.trim()) throw new Error("--out is required.");
  if (!sqliteBinary.trim()) throw new Error("--sqlite-binary must not be empty.");
  return { exportBundle: resolve(exportBundle), output: resolve(output), sqliteBinary };
}

export async function normalizeD1ExportBundle(
  options: NormalizeD1ExportBundleOptions,
): Promise<D1NormalizationReceipt> {
  const retiredSchemaArchivePath = `${options.output}.retired.sqlite3`;
  for (const path of [options.output, retiredSchemaArchivePath]) {
    if (await access(path).then(() => true, () => false)) throw new Error(`Refusing to overwrite ${path}.`);
  }
  const { sourcePath } = await verifyD1PortableExportBundle(options.exportBundle);
  const receipt = await normalizeD1ExportToTursoDatabase({
    input: sourcePath,
    targetDatabasePath: options.output,
    // One file with no write-ahead log: the migrator refuses any sidecar.
    targetJournalMode: "delete",
    sqliteBinary: options.sqliteBinary,
    retiredSchemaArchivePath,
  });
  await chmod(options.output, 0o600);
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const options = parseArguments(process.argv.slice(2));
  const receipt = await normalizeD1ExportBundle(options);
  process.stdout.write(`${JSON.stringify({
    output: options.output,
    tableCount: receipt.tableCount,
    rowCount: receipt.rowCount,
    discardedColumns: receipt.discardedColumns,
    ignoredSourceTables: receipt.ignoredSourceTables,
    retiredSchemaArchive: receipt.retiredSchemaArchive,
    normalizedValueCount: receipt.normalizedValueCount,
    fingerprint: receipt.portabilityManifest.fingerprint,
    foreignKeyViolations: receipt.foreignKeyViolations,
    integrity: receipt.integrity,
  })}\n`);
}

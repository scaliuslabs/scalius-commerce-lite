// Turns a fenced D1 export into one standalone canonical SQLite file: what a
// backup is rebuilt from (store-backup.ts).
//
// Rows of retired tables go to `<out>.retired.sqlite3`, when there are any.
import { access, chmod } from "node:fs/promises";

import { verifyD1PortableExportBundle } from "./export-d1-portable";
import { type D1NormalizationReceipt, normalizeD1ExportToTursoDatabase } from "./normalize-d1-export-core";

interface NormalizeD1ExportBundleOptions {
  exportBundle: string;
  output: string;
  sqliteBinary: string;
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

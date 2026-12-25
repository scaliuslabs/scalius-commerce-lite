import { DatabaseSync } from "node:sqlite";

/** One statement at a time: strings, quoted names and comments whole, and a trigger with the statements in its body. */
function statementsOf(script: string): string[] {
  const statements: string[] = [];
  let sql = "";
  for (const [token] of script.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/|[^'"`/;-]+|[\s\S]/gu)) {
    if (!token.startsWith("--") && !token.startsWith("/*")) sql += token;
    if (token !== ";" || (/^\s*CREATE\s+TRIGGER\b/iu.test(sql) && !/\bEND\s*;$/iu.test(sql))) continue;
    statements.push(sql);
    sql = "";
  }
  return [...statements, sql].filter((statement) => /[^\s;]/u.test(statement));
}

/**
 * Runs an SQL script on an empty database, as the `sqlite3` command does, without needing it installed: its rows as
 * `a|b|c` lines (a whole REAL as `11`, not `11.0`), its errors as text, and a status that is not 0 after an error.
 * It stops at the first error unless `bail` is false.
 */
export function runSqliteScript(script: string, { bail = true } = {}): { status: number; stdout: string; stderr: string } {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  const rows: string[] = [];
  const errors: string[] = [];
  try {
    for (const sql of statementsOf(script)) {
      try {
        const statement = db.prepare(sql);
        statement.setReturnArrays(true);
        for (const row of statement.all() as unknown as unknown[][]) rows.push(row.map((value) => value ?? "").join("|"));
      } catch (error) {
        errors.push((error as Error).message);
        if (bail) break;
      }
    }
  } finally {
    db.close();
  }
  return { status: errors.length > 0 ? 1 : 0, stdout: rows.map((row) => `${row}\n`).join(""), stderr: errors.join("\n") };
}

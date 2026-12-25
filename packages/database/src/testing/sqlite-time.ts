import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

/**
 * Every SQL clock call on this connection reads `read()` (ms) as "now". A
 * separate connection evaluates native formats and modifiers; only the
 * implicit or explicit "now" argument changes. Returns the evaluator's close.
 */
export function readSqliteTimeFrom(sqlite: DatabaseSync, read: () => number): () => void {
  const evaluator = new DatabaseSync(":memory:");
  const statements = new Map<string, StatementSync>();
  for (const name of ["unixepoch", "strftime", "julianday", "date", "time", "datetime"]) {
    sqlite.function(name, { varargs: true }, (...input) => {
      const args: SQLInputValue[] = [...input];
      const index = name === "strftime" ? 1 : 0;
      const value = args[index];
      const timestamp = new Date(read()).toISOString();
      if (args.length === index) args.push(timestamp);
      else if (typeof value === "string" && value.toLowerCase() === "now") args[index] = timestamp;
      else if (value === "subsec" || value === "subsecond") args.splice(index, 0, timestamp);
      const key = `${name}:${args.length}`;
      let statement = statements.get(key);
      if (!statement) {
        statement = evaluator.prepare(`SELECT ${name}(${args.map(() => "?").join(",")}) AS value`);
        statements.set(key, statement);
      }
      return statement.get(...args)!.value as SQLInputValue;
    });
  }
  return () => evaluator.close();
}

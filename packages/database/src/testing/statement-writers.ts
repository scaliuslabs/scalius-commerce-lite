/**
 * Test-only: every statement a test database is sent is written twice, by the store's one-pass writer
 * (`drizzle-sql-text.ts`) and by Drizzle's own, and a difference in the text or in a value fails the test that made the
 * statement. The harnesses of all three databases import this, so the check covers what the statement census records,
 * and the statements only PostgreSQL is sent as well.
 *
 * Never import this from Worker code.
 */
import { isDeepStrictEqual } from "node:util";
import { drizzleWriter, type StatementWriter, installStatementWriter } from "../drizzle-sql-text";

/** `writer`, refusing a statement that it writes in another way than Drizzle does. */
export function checkedAgainstDrizzle(writer: StatementWriter): StatementWriter {
  return function checked(chunks, config) {
    // A writer moves the position on as it binds, so each starts from its own.
    const start = config.paramStartIndex?.value ?? 0;
    const written = writer.call(this, chunks, config);
    // Drizzle's writer calls itself through its class for every nested part.
    const current = installStatementWriter(drizzleWriter);
    let expected;
    try {
      expected = drizzleWriter.call(this, chunks, { ...config, paramStartIndex: { value: start } });
    } finally {
      installStatementWriter(current);
    }
    if (written.sql !== expected.sql || !isDeepStrictEqual(written.params, expected.params)) {
      throw new Error(`The store's writer and Drizzle's differ on a statement.\nDrizzle: ${expected.sql}\nStore:   ${written.sql}`);
    }
    return written;
  };
}

const installed = installStatementWriter(drizzleWriter);
installStatementWriter(installed === drizzleWriter ? drizzleWriter : checkedAgainstDrizzle(installed));

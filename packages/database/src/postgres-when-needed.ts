// A statement that seldom has something to do, and is large: PostgreSQL would plan it at every call, and hold what the
// transaction has written meanwhile. The listing row of a product is made again from all its SKUs, prices and options,
// 15 ms of planning, and an order changes it only when a SKU runs out.
//
// The statement names the rows it has work for in one place, `IN (whenAny(question))`. SQLite reads that as the condition
// it is. On PostgreSQL the question is asked first and by itself, and the statement (with the hold before it that asks
// the same) is handed over as a text: it is read, planned and run only when the question finds a row.
import { sql, type SQL } from "drizzle-orm";

const OPENS = "/* scalius:when-any */";
const CLOSES = "/* scalius:when-any-end */";
const QUESTION = /\/\* scalius:when-any \*\/([\s\S]*?)\/\* scalius:when-any-end \*\//;
/** String literals and quoted names, which are passed over, and the places of bound values. */
const PLACES = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(\d+)/g;

/** The question whose rows are all the work the statement around it has. */
export const whenAny = (question: SQL): SQL => sql`${sql.raw(OPENS)} ${question} ${sql.raw(CLOSES)}`;

interface Statement {
  sql: string;
  params: readonly unknown[];
}

/** The statement with its values written in: as the untyped literals PostgreSQL takes a bound text for. */
function written({ sql: text, params }: Statement): string {
  return text.replace(PLACES, (found, place: string | undefined) => {
    if (place === undefined) return found;
    const value = params[Number(place) - 1];
    if (value === null || value === undefined) return "NULL";
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") throw new Error("A statement run when needed binds texts and numbers.");
    return `'${String(value).replaceAll("'", "''")}'`;
  });
}

/** Two statements of a PostgreSQL batch, the hold and what it is for, as one that asks first; null when they are not such a pair. */
export function whenNeeded(hold: Statement, statement: Statement): [Statement, Statement] | null {
  if (!hold.sql.includes(OPENS) || !statement.sql.includes(OPENS)) return null;
  const [texts, questions] = [[hold, statement].map(written), [] as string[]];
  for (const text of texts) questions.push(QUESTION.exec(text)![1]!);
  if (questions[0] !== questions[1]) return null;
  return [
    { sql: "SELECT 1 WHERE false", params: [] },
    { sql: `SELECT scalius_compat.run_each($1::text[]) WHERE EXISTS (${questions[0]})`, params: [texts] },
  ];
}

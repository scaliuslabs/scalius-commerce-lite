// What an app's records add up to (`ctx.objects.<type>.totals`). The database
// keeps the rows with every write (the triggers of `object_records`); this reads them.
import type { Database } from "@scalius/database/client";
import { objectTotals } from "@scalius/database/schema";
import { OBJECT_TOTALS_ROWS_MAX, type IndexScalar, type ObjectTotalsRow } from "@scalius/shared/plugins/app-storage";
import { objectTypeId, type ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import { and, eq, gte, lt, sql, type AnyColumn } from "drizzle-orm";
import { storeCurrencyFromCode } from "../settings";
import { ObjectError } from "./errors";
import { addTotals, planTotals } from "./index-encoding";
import { readThrough, readWhere, totalSlot, type ObjectWhere } from "./records";

export async function readObjectTotals(
  db: Database, namespace: string, object: string, declaration: ObjectTypeDeclaration, name: string,
  query: { where?: ObjectWhere; groupBy?: string[] } = {},
): Promise<{ rows: ObjectTotalsRow[] }> {
  if (typeof query !== "object" || query === null) throw new ObjectError("object_unindexed_query", "A query is an object with where and groupBy.");
  const plan = planTotals(declaration, name, await readWhere(db, declaration, query.where), query.groupBy);
  const typeId = objectTypeId(namespace, object);
  // As text: a driver rounds a number past 2^53, and such a sum is refused, never rounded.
  const amount = (column: AnyColumn) => sql<string>`CAST(${column} AS TEXT)`;
  const { rows, state } = await readThrough(db, typeId, declaration, totalSlot(plan.id),
    db.select({ by: objectTotals.byJson, n: objectTotals.n, s1: amount(objectTotals.s1), s2: amount(objectTotals.s2), s3: amount(objectTotals.s3), s4: amount(objectTotals.s4) })
      .from(objectTotals)
      .where(and(eq(objectTotals.typeId, typeId), eq(objectTotals.total, plan.id), plan.range ? and(gte(objectTotals.key, plan.range.gte), lt(objectTotals.key, plan.range.lt)) : undefined))
      .limit(OBJECT_TOTALS_ROWS_MAX + 1));
  return {
    rows: addTotals(declaration, plan, rows.map((row) => ({ by: JSON.parse(row.by) as IndexScalar[], n: row.n, s: [row.s1, row.s2, row.s3, row.s4] })),
      { currencyCode: storeCurrencyFromCode(state?.currencyCode) }),
  };
}

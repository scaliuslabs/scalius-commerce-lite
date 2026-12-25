// What an app developer reads when a manifest, a dashboard screen or a
// template holds a key the schema does not know.
import type { z } from "zod";

/**
 * A parse's `error` map: a refused key names the keys there are (`Unrecognized
 * key: "group". The keys here: id, title, placement, route, tabs.`). Every
 * other issue keeps its own words.
 */
export const nameKnownKeys: z.core.$ZodErrorMap = (issue) => {
  if (issue.code !== "unrecognized_keys") return undefined;
  const shape = (issue.inst as z.ZodObject | undefined)?.shape;
  if (!shape) return undefined;
  const refused = issue.keys.map((key) => `"${key}"`).join(", ");
  return `Unrecognized key${issue.keys.length > 1 ? "s" : ""}: ${refused}. The keys here: ${Object.keys(shape).join(", ")}.`;
};

// What unit a result's amounts are in, beside the result: a model that reads
// `revenue: 102380` cannot tell 102,380.00 from 1,023.80, and only a field
// whose name ends in `Minor` says so itself. The unit is read from the
// response schema's money markers (`majorMoney`), never guessed from a name.
import { moneyMarkerOf } from "@scalius/shared/money-field";
import { resolveComponentSchemaRef } from "@scalius/shared/openapi-schema-refs";
import { AGENT_COMPONENT_SCHEMAS } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";

const majorFields = new WeakMap<AgentOperationManifestEntry, readonly string[]>();

function collect(value: unknown, name: string | null, seen: Set<unknown>, found: Set<string>): void {
  const schema = resolveComponentSchemaRef(value, AGENT_COMPONENT_SCHEMAS);
  if (!schema || typeof schema !== "object" || seen.has(schema)) return;
  if (name && moneyMarkerOf(schema)?.unit === "major") found.add(name);
  seen.add(schema);
  const node = schema as Record<string, unknown>;
  for (const [key, child] of Object.entries((node.properties ?? {}) as Record<string, unknown>)) collect(child, key, seen, found);
  for (const child of [node.items, node.additionalProperties]) collect(child, name, seen, found);
  for (const variants of [node.anyOf, node.oneOf, node.allOf]) if (Array.isArray(variants)) for (const child of variants) collect(child, name, seen, found);
}

/** The unit of the decimal amounts `data` carries, for the result's `meta`; nothing when it carries none. */
export function amountUnitsMeta(operation: AgentOperationManifestEntry, data: unknown): { amountUnits?: string } {
  let fields = majorFields.get(operation);
  if (!fields) {
    const found = new Set<string>();
    collect(operation.outputSchema, null, new Set(), found);
    majorFields.set(operation, fields = [...found]);
  }
  if (fields.length === 0) return {};
  const text = JSON.stringify(data) ?? "";
  const shown = fields.filter((field) => text.includes(`${JSON.stringify(field)}:`));
  return shown.length > 0 ? { amountUnits: `${shown.join(", ")}: major units, not cents` } : {};
}

// The read that shows what a change saved, and what to ask it. It is run after
// a write (`verify`), and named where a change has no preview or its answer got
// lost. A check that looks at another record is worse than none: an assistant
// told "not found" sends the change again. So a read is used only when each of
// its inputs is the changed record's own, from the write's address or its
// answer, and by the name both use.
import { AGENT_OPERATIONS_BY_ID } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";
import type { AgentOperationInput } from "../dispatch-error";
import { answerFields, requiredParameters } from "./describe";

export interface ReadBack {
  operation: AgentOperationManifestEntry;
  /** What to ask it; null when only its name helps: a list, or a record whose id nobody holds yet. */
  input: AgentOperationInput | null;
}

/** A bulk change answers the run that carries it, whatever it changes. */
const RUN_READ = "dashboard.resources.bulk_runs.get";
/** One record under two addresses. */
const SAME_ADDRESS: Readonly<Record<string, string>> = { "shipping-methods": "shipping-zones", profiles: "shipping-profiles", "normalized-values": "values", transfers: "inventory-transfers" };
/** The answer names the new record; the address named the one it was made from. */
const COPIES: ReadonlySet<string> = new Set(["dashboard.products.duplicate"]);
const REMOVES = /(?:^|_)(?:delete|remove|trash|erase|purge|uninstall)(?:_|$)/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const tailOf = (operationId: string) => operationId.slice(operationId.lastIndexOf(".") + 1);
const isList = (operationId: string) => /(?:^|_)list$/.test(tailOf(operationId));

/** Whether the change takes its record away, so that not finding it is what was asked for. */
export const removesRecord = (operation: AgentOperationManifestEntry): boolean => operation.method === "DELETE" || REMOVES.test(tailOf(operation.operationId));

/**
 * The reads beside a change, the closest first: the one named for the same part (`customers.segments_create`
 * -> `segments_get`), the record's own, then the resources API's, the lists last.
 */
function readsBeside({ operationId }: AgentOperationManifestEntry): AgentOperationManifestEntry[] {
  const prefix = operationId.slice(0, operationId.lastIndexOf("."));
  const [surface, ...rest] = prefix.split(".");
  const resources = rest[0] === "resources" ? null : [surface, "resources", ...rest].join(".");
  const part = /^.+_(?=[^_]+$)/.exec(tailOf(operationId))?.[0];
  return [
    ...(part ? [`${prefix}.${part}get`, `${prefix}.${part}list`] : []),
    `${prefix}.get`,
    ...(resources ? [`${resources}.get`] : []),
    `${prefix}.get_section`,
    `${prefix}.list`,
    ...(resources ? [`${resources}.list`] : []),
  ].flatMap((id) => (AGENT_OPERATIONS_BY_ID[id]?.risk === "read" ? [AGENT_OPERATIONS_BY_ID[id]] : []));
}

/** Each path parameter with the address segment it follows: `products/{id}` is a product's id. */
function addressOf(pathTemplate: string): { owners: Map<string, string>; segments: string[] } {
  const segments = pathTemplate.split("/").filter(Boolean).map((segment) => SAME_ADDRESS[segment] ?? segment);
  const owners = new Map<string, string>();
  segments.forEach((segment, at) => {
    if (segment.startsWith("{")) owners.set(segment.slice(1, -1), segments[at - 1] ?? "");
  });
  return { owners, segments };
}

/** What a read's record is called: `gift_card` of `gift_cards.get`, `segment` of `customers.segments_get`. */
function nounOf(operationId: string): string {
  const parts = operationId.split(".");
  const plural = parts.at(-1)!.replace(/_?get(?:_section)?$/, "") || parts.at(-2)!;
  return plural.replace(/ies$/, "y").replace(/(ss|x|ch)es$/, "$1").replace(/([^s])s$/, "$1");
}

/**
 * The record's id in a write's answer: under a name both answers use or the read's own word for it, or the answer's
 * own id. A read that answers the record itself (its `id` at the top) names other records inside it: a transfer's
 * `origin` is a location.
 */
function idInAnswer(read: AgentOperationManifestEntry, data: unknown): unknown {
  if (!isRecord(data)) return undefined;
  const noun = nounOf(read.operationId);
  const fields = answerFields(read);
  const shared = new Set(fields.includes("id") ? [] : fields);
  const nested = Object.entries(data).find(([key, value]) => {
    const name = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    return isRecord(value) && value.id !== undefined && (shared.has(key) || noun === name || noun.endsWith(`_${name}`));
  });
  return nested ? (nested[1] as Record<string, unknown>).id : data.id;
}

/** The read's input for the record this write changed; null when one of its parts is not known to be that record's. */
function inputFor(write: AgentOperationManifestEntry, read: AgentOperationManifestEntry, writeInput: AgentOperationInput, data: unknown): AgentOperationInput | null {
  const wanted = requiredParameters(read);
  const from = addressOf(write.pathTemplate);
  const to = addressOf(read.pathTemplate);
  const own = [...to.owners.keys()].at(-1);
  const input: { path?: Record<string, string>; query?: Record<string, string> } = {};
  for (const { in: place, name } of wanted) {
    const addressed = place === "path" && !(COPIES.has(write.operationId) && name === own) && from.owners.get(name) === to.owners.get(name);
    const value = addressed ? writeInput.path?.[name]
      : place === "path" ? (name === own ? idInAnswer(read, data) : undefined)
        : writeInput.query?.[name] ?? (isRecord(writeInput.body) ? writeInput.body[name] : undefined);
    if (typeof value !== "string" && typeof value !== "number") return null;
    input[place] = { ...input[place], [name]: String(value) };
  }
  return input;
}

/**
 * The reads that show this change, best first, each with its input once that is known. `data` is the write's answer,
 * absent before it ran or when the answer got lost.
 */
export function readsBack(write: AgentOperationManifestEntry, writeInput: AgentOperationInput, data?: unknown): ReadBack[] {
  const run = isRecord(data) && isRecord(data.run) ? data.run.id : undefined;
  const runRead = AGENT_OPERATIONS_BY_ID[RUN_READ];
  if (runRead && answerFields(write).includes("run")) return [{ operation: runRead, input: typeof run === "string" ? { path: { id: run } } : null }];
  const reads = readsBeside(write).map((operation) => ({ operation, input: inputFor(write, operation, writeInput, data) }));
  const ready = reads.filter(({ operation, input }) => input !== null && !isList(operation.operationId));
  // A list is named, never read here: the record may be past its first page.
  const lists = reads.filter(({ operation, input }) => input !== null && isList(operation.operationId)).map(({ operation }) => ({ operation, input: null }));
  // The record's own read, once its id is known: only where this write makes the record.
  const later = data === undefined && write.method === "POST" && addressOf(write.pathTemplate).owners.size === 0
    ? reads.filter(({ operation, input }) => input === null && operation.pathTemplate.split("{").length === 2 && nounOf(operation.operationId) === nounOf(write.operationId.replace(/create$/, "get")))
    : [];
  return [...ready, ...later, ...lists];
}

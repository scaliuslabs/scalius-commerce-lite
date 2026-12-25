// What a change is, whoever asks for it and however: a digest of the
// operation and of the input that has an effect. Every agent write leaves it
// on its audit row, on both lanes, so an approval can say that exactly this
// change ran before, also when another connection ran it or only its retry
// key or a revision differs.
import { sha256Hex } from "@scalius/shared/hash";
import { approvalFieldDisposition } from "@scalius/shared/agent-approval";
import type { AgentOperationPolicy } from "../openapi/agent-operation-manifest";
import type { AgentOperationInput } from "./dispatch-error";

type MarkedOperation = Pick<AgentOperationPolicy, "operationId" | "risk" | "idempotency">;

/** One gated operation of an approval, as it is looked for among the changes that ran. */
export interface ChangeMark {
  change: string;
  /** A digest of the retry key the request carries, or null when each run gets its own. */
  key: string | null;
  /** Run twice, it moves money twice: the contract makes it carry a retry key for that. */
  money: boolean;
}

/** The names a body gives its own retry key, beside the Idempotency-Key header; it wins over the header (routes/admin/idempotency-key.ts). */
const BODY_KEYS = ["requestKey", "idempotencyKey", "commandKey", "operationKey"] as const;

/** A value with its object keys in order, so one meaning has one digest. */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/** The input without what changes nothing. `continueRunId` stays: finishing a stopped run is not running it again. */
function withEffect(value: unknown, path: string): unknown {
  if (Array.isArray(value)) return value.map((item) => withEffect(item, `${path}.*`));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    const at = `${path}.${key}`;
    if (item === undefined || (key !== "continueRunId" && approvalFieldDisposition(at) === "no_effect")) return [];
    return [[key, withEffect(item, at)]];
  }));
}

/** A path's or a query's values as a request carries them: text, whichever lane they came by. */
const asSent = (values: unknown): unknown => Object.fromEntries(
  Object.entries((values ?? {}) as Record<string, unknown>).map(([key, value]) => [key, Array.isArray(value) ? value.map(String) : String(value)]),
);

async function changeDigest(operation: MarkedOperation, input: AgentOperationInput): Promise<string> {
  const body = withEffect(input.body ?? {}, "body");
  return (await sha256Hex(JSON.stringify(canonical([
    operation.operationId,
    withEffect(asSent(input.path), "path"),
    withEffect(asSent(input.query), "query"),
    body,
  ])))).slice(0, 32);
}

const keyDigest = async (key: string) => (await sha256Hex(key)).slice(0, 12);

function bodyKey(input: AgentOperationInput): string | undefined {
  const body = input.body as Record<string, unknown> | null | undefined;
  if (typeof body !== "object" || body === null) return undefined;
  return BODY_KEYS.map((name) => body[name]).find((key): key is string => typeof key === "string" && key !== "");
}

/** The mark of a change that is asked for. */
export async function changeMark(operation: MarkedOperation, input: AgentOperationInput): Promise<ChangeMark> {
  const key = bodyKey(input) ?? input.idempotencyKey;
  return {
    change: await changeDigest(operation, input),
    key: key ? await keyDigest(key) : null,
    money: operation.risk === "financial" && operation.idempotency === "required",
  };
}

/** The mark a run leaves on its audit row: the change, and the retry keys it ran under. */
export async function runMark(operation: MarkedOperation, input: AgentOperationInput): Promise<Record<string, string>> {
  const keys = await Promise.all([bodyKey(input), input.idempotencyKey].flatMap((key) => key ? [keyDigest(key)] : []));
  return { change: await changeDigest(operation, input), ...(keys.length > 0 ? { changeKeys: keys.join(".") } : {}) };
}

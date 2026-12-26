// The plugin bridge (packages/plugin-sdk/docs/apps.md, "Execution boundary"): one host
// class implementing every capability a plugin's `ctx` reaches. A sandboxed
// plugin calls it over RPC through the `PluginBridge` WorkerEntrypoint
// (bridge-entrypoint.ts); a bundled plugin calls the same class in-process
// (loaders/bundled.ts). Every method checks the installation's authority,
// which the host derives from the manifest and grant and binds into the props
// (a plugin holds only the stub, never the props).
//
// Errors cross as plain `Error("[code] message")` in both loaders, so plugin
// code sees identical failures sandboxed or bundled.

import type { Database } from "@scalius/database/client";
import type {
  PluginApiResult,
  PluginObjectQuery,
  PluginTotalsQuery,
  PluginTotalsRow,
} from "@scalius/plugin-sdk";
import { PluginError } from "@scalius/core/modules/plugins";
import { ObjectError, type ObjectRecordVersion, type ObjectOperation, type ObjectQueryResult } from "@scalius/core/modules/objects";
import type { ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import { merchantHostRefusal } from "@scalius/shared/plugins/merchant-hosts";
import { appObjectAbsent, appObjectReader, appObjectReadOnly } from "@scalius/shared/plugins/app-object-reads";
import { checkOutboundUrl, describeOutboundUrlIssue } from "@scalius/shared/outbound-url";
import { MAX_IN_REQUEST_TIMEOUT_MS, ProviderTimeoutError, providerFetch } from "@scalius/core/integrations/provider-fetch";
import { isPluginHostAllowed } from "@scalius/shared/plugins/manifest";
import type { PluginCustomerRoleGrant } from "@scalius/shared/plugins/customer-roles";
import type { PluginJob } from "@scalius/shared/plugins/jobs";
import type { PluginMessageResult } from "@scalius/shared/plugins/messaging";
import type { EmailInput, PushInput, SmsInput } from "./messaging";
import type { ChatInput } from "./messaging-chat";
import type { PluginFile, PluginFileSlice } from "@scalius/shared/plugins/uploads";
import { checkPluginFile, pluginFileBytes } from "@scalius/shared/plugins/app-files";
import type { AppFileStep } from "@scalius/core/modules/app-files";
import type { PluginPrincipal } from "../agent-access/types";
import { lentRightsMetadata, pluginWithinRate, readLiveApproval, resolvePluginPrincipal } from "./authority";
import { storeLimits } from "@scalius/shared/capacity";

/** What the host lets one installation do, derived from its manifest and approved grant. */
export interface PluginBridgeAuthority {
  allowedHosts: string[];
  /** It may also reach the hosts the store owner agreed to; each request asks which (never bound here). */
  merchantHosts?: boolean;
  objects: Record<string, ObjectTypeDeclaration>;
  /** Other apps' types it reads, by full name; each call asks the store whether it still may. */
  appObjects?: string[];
  /** Declared custom fields (owner type + key), all in the plugin's own namespace. */
  customFields: Array<{ ownerType: string; key: string; name: string; type: string; description?: string; storefrontVisible: boolean; to?: string }>;
  /** The app's name and the order timeline entry kinds it declares (`manifest.admin.timeline`). */
  appName?: string;
  timeline?: Array<{ kind: string; title: string }>;
  /** The background jobs it declares (`manifest.jobs`); absent from hosts before jobs: none. */
  jobs?: string[];
}

export interface PluginBridgeProps {
  pluginId: string;
  version: string;
  authority: PluginBridgeAuthority;
  /**
   * Set while the plugin runs a provider operation: the store's messaging is
   * refused (an SMS or email provider sending through the store's messaging
   * would call itself), everything else its grant allows is available.
   */
  provider?: { kind: string };
  /** Private host metadata, never accepted from plugin input. */
  operator?: { userId: string };
  /** The job step this run is, so a step run again writes its part of a file once. */
  step?: AppFileStep;
  /**
   * The store's quotas for this run (packages/plugin-sdk/docs/apps.md, "Quotas"):
   * calls per run (counted here for bundled apps; the sandbox counts its
   * own), and whether the app's measured storage is at its size limit, when
   * writes that add data are refused and recorded as a breach.
   */
  limits?: { subrequests: number; storageFull: boolean; storageBytes: number; breachesBeforeStop: number };
}

/** An `http.fetch` result as it crosses the bridge (the wrapper adds text()/json()). */
export interface PluginHttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface PluginKvSetOptions {
  ttlSeconds?: number;
  secret?: boolean;
  expectedRevision?: number | null;
}

export interface PluginHttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

/** `queued` is for apps built before `status`: out of the SDK's types, and it goes at 2.0.0. */
const withQueued = (answer: PluginMessageResult): PluginMessageResult => Object.assign({ queued: answer.status === "sent" }, answer);

/** The RPC surface: plain data in, plain data out. */
export interface PluginBridgeApi {
  apiCall(operation: string, input?: unknown): Promise<PluginApiResult>;
  /** The record and its revision (what a conditional write names), or null. */
  objectsGet(object: string, id: string): Promise<ObjectRecordVersion | null>;
  objectsGetByHandle(object: string, handle: string): Promise<(ObjectRecordVersion & { id: string }) | null>;
  /** Puts and deletes across objects, all-or-nothing, each optionally at an expected revision. */
  objectsWrite(operations: ObjectOperation[]): Promise<Array<number | null>>;
  objectsQuery(object: string, query?: PluginObjectQuery): Promise<ObjectQueryResult>;
  objectsCount(object: string, where?: PluginObjectQuery["where"]): Promise<number>;
  objectsTotals(object: string, name: string, query?: PluginTotalsQuery): Promise<{ rows: PluginTotalsRow[] }>;
  kvGet(key: string): Promise<{ value: unknown; revision: number } | null>;
  /** With `expectedRevision` only while the live entry is still at it (null: absent). */
  kvSet(key: string, value: unknown, options?: PluginKvSetOptions): Promise<{ revision: number }>;
  kvDelete(key: string): Promise<void>;
  kvList(prefix?: string): Promise<string[]>;
  httpFetch(url: string, init?: PluginHttpInit): Promise<PluginHttpResult>;
  customFieldsGet(ownerType: string, ownerId: string): Promise<Record<string, unknown>>;
  customFieldsSet(ownerType: string, ownerId: string, values: Record<string, unknown>): Promise<void>;
  messagingEmail(input: EmailInput): Promise<PluginMessageResult>;
  messagingSms(input: SmsInput): Promise<PluginMessageResult>;
  messagingNotifyStaff(input: { title: string; body?: string; url?: string }): Promise<void>;
  /** A message to one buyer where they chat: their open thread, or a WhatsApp template. */
  messagingChat(input: ChatInput): Promise<PluginMessageResult>;
  /** A push to one buyer (`customers.view`): Web Push or the store's app push provider. */
  messagingPush(input: PushInput): Promise<{ delivered: boolean }>;
  /** A typed line on an order's timeline (`orders.edit`, a declared kind). */
  timelineAdd(input: { orderId: string; kind: string; message: string; fields?: Record<string, string | number | boolean>; idempotencyKey?: string }): Promise<{ id: string }>;
  /** Holds an order for staff review (`orders.edit`): one per order and app. */
  ordersHold(input: { orderId: string; reason: string }): Promise<void>;
  /** Releases the hold the app placed (`orders.change_status`), under the order revision. */
  ordersRelease(input: { orderId: string; expectedRevision: number }): Promise<{ revision: number; replayed: boolean }>;
  /** Risk advice on an order (`orders.edit`): one per order and app. */
  ordersAssessRisk(input: { orderId: string; level: "low" | "medium" | "high"; reasons: string[] }): Promise<void>;
  /** The buyer's earlier orders, counts only (`orders.view`). */
  ordersRiskHistory(orderId: string): Promise<{ orders: number; cancelled: number; returnedToSender: number }>;
  /** Grants one of the app's own roles to a customer (`customers.view`); re-granting updates `ref`. */
  customerRolesGrant(customerId: string, role: string, ref?: string | null): Promise<void>;
  /** Removes one of the app's roles from a customer (`customers.view`); idempotent. */
  customerRolesRevoke(customerId: string, role: string): Promise<void>;
  /** The app's roles on a customer (`customers.view`), by role. */
  customerRolesList(customerId: string): Promise<PluginCustomerRoleGrant[]>;
  /** Starts one of the app's declared background jobs (`key`: idempotent per app and job; `at`: not before that time). */
  jobsStart(name: string, options?: { input?: unknown; key?: string; at?: string }): Promise<{ id: string; status: PluginJob["status"] }>;
  /** One of the app's jobs, or null (another app's id reads as not found). */
  jobsGet(id: string): Promise<PluginJob | null>;
  /** The app's jobs, newest first. */
  jobsList(options?: { name?: string; limit?: number }): Promise<PluginJob[]>;
  /** Stops a waiting or running job (`cancelled`), by id or by the name and key it was started under (null when there is none). */
  jobsCancel(job: string | { name: string; key: string }): Promise<PluginJob | null>;
  /** A file the app makes, or the store fetches for it from an approved host. */
  filesCreate(file: unknown): Promise<PluginFile>;
  /** Adds to the end of a file the app made. */
  filesAppend(id: string, data: unknown): Promise<PluginFile>;
  /** One of the app's files (made by it, or given by staff), or null. */
  filesGet(id: string): Promise<PluginFile | null>;
  /** One slice of a file of text: at most 256 KiB from `offset`, ending after its last whole line. */
  filesRead(id: string, options?: { offset?: number; length?: number }): Promise<PluginFileSlice>;
  /** Ends the file; false when there was none. */
  filesDelete(id: string): Promise<boolean>;
}

/** Where the bridge runs: the Worker env and context of the current request. */
export interface PluginBridgeEnvironment {
  env: Env;
  ctx: ExecutionContext;
  db(): Database;
  /** The request env with derived secrets and Platform origins (composed lazily, once). */
  composedEnv(): Promise<Env>;
  /** Test seam: where work after the response goes (default: `ctx.waitUntil`). */
  afterResponse?: (work: () => Promise<unknown>) => void;
}

export const PLUGIN_HTTP_MAX_REDIRECTS = 5;
export const PLUGIN_HTTP_MAX_RESPONSE_BYTES = 1024 * 1024;
export const PLUGIN_HTTP_MAX_REQUEST_BYTES = 1024 * 1024;
export const PLUGIN_HTTP_DEFAULT_TIMEOUT_MS = 10_000;
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
/** Request headers a plugin may not set: the runtime, the platform and the network own them. */
const FORBIDDEN_REQUEST_HEADERS = /^(?:host|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|proxy-.*|cf-.*|x-forwarded-.*|x-real-ip|forwarded|via)$/i;
const CREDENTIAL_HEADERS = /^(?:authorization|cookie|proxy-authorization)$/i;

export { isPluginHostAllowed };

function fail(code: ConstructorParameters<typeof PluginError>[0], message: string): never {
  throw new PluginError(code, message);
}

/** The error shape that crosses the bridge in both loaders. */
export function toBridgeError(error: unknown, pluginId: string, method: string): Error {
  if (error instanceof ObjectError) return new Error(`[${error.objectCode}] ${error.message}`);
  if (error instanceof PluginError) return new Error(`[${error.pluginCode}] ${error.message}`);
  if (error instanceof Error && error.name === "AppFileError" && "fileCode" in error) return new Error(`[${String(error.fileCode)}] ${error.message}`);
  // Never forward internals; log masked metadata only.
  const name = error instanceof Error ? error.name : typeof error;
  console.warn(`[plugins] ${pluginId} bridge ${method} failed (${name})`);
  return new Error("[internal_error] The platform could not complete the request.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class PluginBridgeHost implements PluginBridgeApi {
  constructor(
    private readonly props: PluginBridgeProps,
    private readonly runtime: PluginBridgeEnvironment,
  ) {}

  private calls = 0;

  private get pluginId(): string {
    return this.props.pluginId;
  }

  /** Refuses the call and records a breach (repeated breaches stop the app). */
  private async overQuota(kind: "subrequests" | "storage", code: "quota_subrequests" | "quota_storage", message: string): Promise<never> {
    const { recordPluginBreach } = await import("@scalius/core/modules/plugins");
    await recordPluginBreach(this.runtime.db(), this.pluginId, {
      kind,
      detail: message,
      threshold: this.props.limits?.breachesBeforeStop ?? Number.POSITIVE_INFINITY,
    }).catch(() => undefined);
    fail(code, message);
  }

  private async bounded<T>(method: string, work: () => Promise<T>): Promise<T> {
    try {
      this.calls += 1;
      const limit = this.props.limits?.subrequests;
      if (limit !== undefined && this.calls > limit) {
        await this.overQuota("subrequests", "quota_subrequests", `More than ${limit} platform calls in one run.`);
      }
      if (this.props.provider && method.startsWith("messaging")) {
        fail("messaging_not_allowed", "Provider operations reach their provider with ctx.http, not the store's messaging.");
      }
      return await work();
    } catch (error) {
      throw toBridgeError(error, this.pluginId, method);
    }
  }

  /**
   * A method on the app's own data (its records, keys, files, requests).
   * What its person may do in the store does not bear on it, but a run for a
   * person ends with the app: it is asked again whether the app still runs.
   */
  private async guard<T>(method: string, work: () => Promise<T>): Promise<T> {
    return this.bounded(method, async () => {
      if (this.props.operator) {
        const live = await readLiveApproval(this.runtime.db(), this.pluginId);
        if (live?.installation.version !== this.props.version) fail("installation_inactive", "The app is not active.");
      }
      return work();
    });
  }

  /**
   * A method that touches the store: as ctx.api's, its principal is resolved
   * at each call, so it ends with the app, with its person's access and with
   * the right that lent it, also from a `ctx` kept past the answer; and a call
   * for a person is in the audit, with the rights it leaned on. `undone` is
   * for a call that answers and still did not do it: a message not sent.
   */
  private async asking<T>(method: string, risk: "read" | "write", work: (principal: PluginPrincipal, undone: (what: string) => void) => Promise<T>): Promise<T> {
    return this.bounded(method, async () => {
      const { operator } = this.props;
      const principal = await resolvePluginPrincipal(this.runtime.db(), this.pluginId, operator);
      if (!principal || principal.version !== this.props.version) fail("installation_inactive", "The app is not active.");
      let outcome: "success" | "denied" | "failed" = "failed";
      let errorClass: string | null = null;
      try {
        const result = await work(principal, (what) => { errorClass = what; });
        if (errorClass === null) outcome = "success";
        return result;
      } catch (error) {
        errorClass = error instanceof PluginError ? error.pluginCode : "internal_error";
        if (errorClass.endsWith("_not_allowed") || errorClass === "object_forbidden") outcome = "denied";
        throw error;
      } finally {
        if (operator) {
          const { writeAgentAuditEvent } = await import("../agent-access/audit");
          // As in the dispatcher: a call that ran is not turned into a failure by its audit row.
          await writeAgentAuditEvent(this.runtime.db(), {
            grantId: null, credentialId: null, ownerUserId: operator.userId, resource: "dashboard", pluginId: this.pluginId,
            operationId: `ctx.${method}`, risk, outcome, errorClass, metadata: lentRightsMetadata(principal),
          }).catch(() => undefined);
        }
      }
    });
  }

  /** What reaches outside the run (a message, a job, which runs with the app's whole grant) ends for a person with their access to the app. */
  private requireInApp({ operator }: PluginPrincipal, code: "messaging_not_allowed" | "jobs_not_allowed"): void {
    if (operator && !operator.inApp) fail(code, "The person this run is for may not use the app any more.");
  }

  private object(name: string): ObjectTypeDeclaration {
    const declaration = typeof name === "string" && Object.prototype.hasOwnProperty.call(this.props.authority.objects, name)
      ? this.props.authority.objects[name]
      : undefined;
    if (!declaration) fail("object_undeclared_type", `Object type "${String(name)}" is not declared in the manifest.`);
    return declaration;
  }

  private isAppObject(name: unknown): name is string {
    return typeof name === "string" && (this.props.authority.appObjects ?? []).includes(name);
  }

  /**
   * A read of records: of the app's own type, or of another app's the merchant
   * agreed to. The other app's is a read of the store, asked anew each time:
   * the approval, the person, the type and what of it this app may see
   * (core's plugins/app-objects.ts, `appObjectReader`).
   */
  private async reading<T>(
    method: string,
    object: string,
    query: unknown,
    work: (from: { namespace: string; type: string; declaration: ObjectTypeDeclaration; show: <R extends { data: Record<string, unknown> }>(record: R) => R }) => Promise<T>,
  ): Promise<T> {
    if (!this.isAppObject(object)) {
      return this.guard(method, async () => work({ namespace: this.pluginId, type: object, declaration: this.object(object), show: (record) => record }));
    }
    return this.asking(method, "read", async (principal) => {
      if (principal.operator && !principal.operator.inApp) fail("object_forbidden", "The person this run is for may not use the app any more.");
      const [{ readableAppObjects, readsAppObject }, { objectDeclaration }] = await Promise.all([import("@scalius/core/modules/plugins"), import("@scalius/core/modules/objects")]);
      const agreed = principal.appObjects?.agreed ?? {};
      const readable = Object.hasOwn(agreed, object) ? await readableAppObjects(this.runtime.db(), [object]) : new Map<string, never>();
      const found = readable.get(object);
      if (!found || !readsAppObject(agreed, object, readable)) fail("object_not_found", appObjectAbsent(object));
      const declaration = objectDeclaration(found.type);
      // Asked only of a type that holds contacts, so the audit names a right only where it opened one.
      const reader = appObjectReader(declaration, !declaration.fields.some((field) => field.contact) || principal.appObjects!.contacts);
      const refusal = reader.refusal(object, isRecord(query) ? query : {});
      if (refusal) fail("object_forbidden", refusal);
      return work({ namespace: found.type.namespace, type: found.type.type, declaration: reader.declaration, show: (record) => ({ ...record, data: reader.show(record.data) }) });
    });
  }

  // ── api ────────────────────────────────────────────────────────────────

  async apiCall(operation: string, input?: unknown): Promise<PluginApiResult> {
    // Resolves its principal, and writes its audit row, itself (api-call.ts).
    return this.bounded("apiCall", async () => {
      const { callPluginOperation } = await import("./api-call");
      return callPluginOperation({
        pluginId: this.pluginId,
        version: this.props.version,
        operator: this.props.operator,
        operationId: operation,
        input,
        db: this.runtime.db(),
        env: await this.runtime.composedEnv(),
        ctx: this.runtime.ctx,
      });
    });
  }

  // ── objects ────────────────────────────────────────────────────────────

  async objectsGet(object: string, id: string): Promise<ObjectRecordVersion | null> {
    return this.reading("objectsGet", object, null, async ({ namespace, type, show }) => {
      const { getObjectRecordVersion } = await import("@scalius/core/modules/objects");
      const record = await getObjectRecordVersion(this.runtime.db(), namespace, type, id);
      return record && show(record);
    });
  }

  async objectsGetByHandle(object: string, handle: string): Promise<(ObjectRecordVersion & { id: string }) | null> {
    return this.reading("objectsGetByHandle", object, null, async ({ namespace, type, show }) => {
      const { getObjectRecordByHandle } = await import("@scalius/core/modules/objects");
      const record = await getObjectRecordByHandle(this.runtime.db(), namespace, type, handle);
      return record && show(record);
    });
  }

  async objectsWrite(operations: ObjectOperation[]): Promise<Array<number | null>> {
    return this.guard("objectsWrite", async () => {
      if (!Array.isArray(operations)) fail("object_invalid_batch", "A write is a list of operations.");
      const foreign = operations.find((operation) => isRecord(operation) && this.isAppObject(operation.object));
      if (foreign) fail("object_read_only", appObjectReadOnly(String(foreign.object)));
      if (this.props.limits?.storageFull && operations.some((operation) => isRecord(operation) && operation.op === "put")) {
        await this.overQuota("storage", "quota_storage", `The app's storage is full (${formatBytes(this.props.limits.storageBytes)}); delete records to make room.`);
      }
      const { writeObjectRecords } = await import("@scalius/core/modules/objects");
      return writeObjectRecords(this.runtime.db(), this.pluginId, (name) => this.object(name), operations);
    });
  }

  async objectsQuery(object: string, query: PluginObjectQuery = {}): Promise<ObjectQueryResult> {
    return this.reading("objectsQuery", object, query, async ({ namespace, type, declaration, show }) => {
      if (!isRecord(query)) fail("object_unindexed_query", "A query is an object with where, orderBy, limit and cursor.");
      const { queryObjectRecords } = await import("@scalius/core/modules/objects");
      const page = await queryObjectRecords(this.runtime.db(), namespace, type, declaration, query);
      return { ...page, records: page.records.map(show) };
    });
  }

  async objectsCount(object: string, where: PluginObjectQuery["where"] = {}): Promise<number> {
    return this.reading("objectsCount", object, { where }, async ({ namespace, type, declaration }) => {
      const { countObjectRecords } = await import("@scalius/core/modules/objects");
      return countObjectRecords(this.runtime.db(), namespace, type, declaration, where ?? {});
    });
  }

  async objectsTotals(object: string, name: string, query: PluginTotalsQuery = {}): Promise<{ rows: PluginTotalsRow[] }> {
    return this.reading("objectsTotals", object, query, async ({ namespace, type, declaration }) => {
      const { readObjectTotals } = await import("@scalius/core/modules/objects");
      return await readObjectTotals(this.runtime.db(), namespace, type, declaration, name, query) as { rows: PluginTotalsRow[] };
    });
  }

  // ── kv ─────────────────────────────────────────────────────────────────

  async kvGet(key: string): Promise<{ value: unknown; revision: number } | null> {
    return this.guard("kvGet", async () => {
      const { getPluginKvVersion } = await import("@scalius/core/modules/plugins");
      return getPluginKvVersion(this.runtime.db(), this.pluginId, key, this.runtime.env.CREDENTIAL_ENCRYPTION_KEY);
    });
  }

  async kvSet(key: string, value: unknown, options: PluginKvSetOptions = {}): Promise<{ revision: number }> {
    return this.guard("kvSet", async () => {
      const { compareAndSetPluginKv, setPluginKv } = await import("@scalius/core/modules/plugins");
      const { ttlSeconds, secret, expectedRevision }: PluginKvSetOptions = isRecord(options) ? options : {};
      if (this.props.limits?.storageFull) {
        await this.overQuota("storage", "quota_storage", `The app's storage is full (${formatBytes(this.props.limits.storageBytes)}); delete keys or records to make room.`);
      }
      const write = {
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
        ...(secret === true ? { secret, credentialEncryptionKey: this.runtime.env.CREDENTIAL_ENCRYPTION_KEY } : {}),
      };
      return expectedRevision === undefined
        ? setPluginKv(this.runtime.db(), this.pluginId, key, value, write)
        : compareAndSetPluginKv(this.runtime.db(), this.pluginId, key, expectedRevision, value, write);
    });
  }

  async kvDelete(key: string): Promise<void> {
    return this.guard("kvDelete", async () => {
      const { deletePluginKv } = await import("@scalius/core/modules/plugins");
      await deletePluginKv(this.runtime.db(), this.pluginId, key);
    });
  }

  async kvList(prefix?: string): Promise<string[]> {
    return this.guard("kvList", async () => {
      const { listPluginKv } = await import("@scalius/core/modules/plugins");
      return listPluginKv(this.runtime.db(), this.pluginId, prefix ?? "");
    });
  }

  // ── http ───────────────────────────────────────────────────────────────

  async httpFetch(url: string, init: PluginHttpInit = {}): Promise<PluginHttpResult> {
    return this.guard("httpFetch", async () => {
      const response = await this.request(url, init);
      return {
        status: response.status,
        headers: Object.fromEntries([...response.headers].filter(([name]) => !/^set-cookie$/i.test(name))),
        body: await readBoundedText(response),
      };
    });
  }

  /** One request of the app, for its code (`ctx.http`) or for a file of its (`ctx.files.create({ from })`): every address on the way is checked, and the answer is the last one's, its body unread. */
  private async request(url: string, init: PluginHttpInit): Promise<Response> {
    const { allowedHosts, merchantHosts } = this.props.authority;
    if (allowedHosts.length === 0 && !merchantHosts) fail("http_not_allowed", "This plugin declares no allowedHosts, so it has no network access.");
    let agreed: Promise<readonly string[]> | null = null;
    const agreedHosts = () => (agreed ??= this.agreedHosts());
    if (!isRecord(init)) fail("http_invalid_request", "init is an object with method, headers, body and timeoutMs.");
    let method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
    if (!HTTP_METHODS.has(method)) fail("http_invalid_request", `Unsupported method ${method}.`);
    let headers: Record<string, string> = {};
    if (init.headers !== undefined) {
      if (!isRecord(init.headers)) fail("http_invalid_request", "headers is an object of strings.");
      for (const [name, value] of Object.entries(init.headers)) {
        if (typeof value !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/.test(name) || /[\r\n]/.test(value)) {
          fail("http_invalid_request", `Invalid header ${name}.`);
        }
        if (FORBIDDEN_REQUEST_HEADERS.test(name)) fail("http_invalid_request", `The ${name} header is set by the platform.`);
        headers[name] = value;
      }
    }
    const rawBody: unknown = init.body;
    if (rawBody !== undefined && typeof rawBody !== "string") fail("http_invalid_request", "body is a string.");
    let body = rawBody as string | undefined;
    if (body !== undefined && (method === "GET" || method === "HEAD")) fail("http_invalid_request", `${method} requests have no body.`);
    if (body !== undefined && new TextEncoder().encode(body).byteLength > PLUGIN_HTTP_MAX_REQUEST_BYTES) {
      fail("http_invalid_request", "Request bodies are at most 1 MiB.");
    }
    const rawTimeout: unknown = init.timeoutMs ?? PLUGIN_HTTP_DEFAULT_TIMEOUT_MS;
    if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > MAX_IN_REQUEST_TIMEOUT_MS) {
      fail("http_invalid_request", `timeoutMs is 1 to ${MAX_IN_REQUEST_TIMEOUT_MS}.`);
    }
    const timeoutMs = rawTimeout as number;
    // A provider operation runs only when the platform calls it (a send, a
    // lookup, a booking), paced by the request or background run that needs it, so its
    // calls to its own provider are not the app's to limit: an SMS gateway
    // must keep up with a burst of sign-in codes.
    const perMinute = storeLimits().plugins.callsPerMinute;
    if (!this.props.provider && !(await pluginWithinRate(this.runtime.env, "http", this.pluginId, perMinute))) {
      fail("rate_limited", `Over ${perMinute} outbound requests a minute; try again in a minute.`);
    }

    const deadline = Date.now() + timeoutMs;
    let current = url;
    for (let hop = 0; hop <= PLUGIN_HTTP_MAX_REDIRECTS; hop += 1) {
      const target = await this.checkTarget(current, agreedHosts);
      const remaining = deadline - Date.now();
      if (remaining <= 0) fail("http_timeout", "The request timed out.");
      let response: Response;
      try {
        // The app's run waits for the answer (its wall time ends it anyway), so up to the in-request limit.
        response = await providerFetch(target.href, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "manual",
        }, { timeoutMs: remaining, withinRequest: true });
      } catch (error) {
        const timedOut = error instanceof ProviderTimeoutError
          || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
        fail(timedOut ? "http_timeout" : "http_failed", timedOut ? "The request timed out." : `The request to ${target.host} failed.`);
      }
      const location = response.headers.get("Location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel().catch(() => undefined);
        let next: URL;
        try {
          next = new URL(location, target);
        } catch {
          fail("http_failed", "The redirect location is invalid.");
        }
        if (next.origin !== target.origin) {
          headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADERS.test(name)));
        }
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        current = next.href;
        continue;
      }
      return response;
    }
    fail("http_too_many_redirects", `More than ${PLUGIN_HTTP_MAX_REDIRECTS} redirects.`);
  }

  /**
   * https, public, an allowed host, and the default port unless the
   * manifest names that exact `host:port`; checked again on every redirect hop.
   * A host the merchant typed is one the store owner agreed to, as it stands
   * in the database now: one taken away ends here, in a run that has begun too.
   */
  private async checkTarget(value: string, agreedHosts: () => Promise<readonly string[]>): Promise<URL> {
    const checked = checkOutboundUrl(value);
    if (!checked.ok) fail("http_not_allowed", describeOutboundUrlIssue(checked.issue));
    const { hostname, port } = checked.url;
    const { allowedHosts, merchantHosts } = this.props.authority;
    if (!isPluginHostAllowed(hostname, allowedHosts, port) && !(merchantHosts && isPluginHostAllowed(hostname, await agreedHosts(), port))) {
      fail("http_not_allowed", merchantHostRefusal(port ? `${hostname}:${port}` : hostname, merchantHosts === true));
    }
    return checked.url;
  }

  private async agreedHosts(): Promise<readonly string[]> {
    const live = await readLiveApproval(this.runtime.db(), this.pluginId);
    return live?.installation.version === this.props.version ? live.installation.merchantHosts.map(({ host }) => host) : [];
  }

  // ── custom fields ──────────────────────────────────────────────────────

  private declaredFields(ownerType: string) {
    const fields = this.props.authority.customFields.filter((field) => field.ownerType === ownerType);
    if (fields.length === 0) fail("custom_fields_undeclared", `The plugin declares no ${String(ownerType)} custom fields.`);
    return fields;
  }

  async customFieldsGet(ownerType: string, ownerId: string): Promise<Record<string, unknown>> {
    return this.guard("customFieldsGet", async () => {
      const declared = this.declaredFields(ownerType);
      const { readCustomFieldValues } = await import("@scalius/core/modules/custom-fields");
      const { pluginCustomFieldNamespace } = await import("./custom-fields");
      const namespace = pluginCustomFieldNamespace(this.pluginId);
      const owner = await readCustomFieldValues(this.runtime.db(), ownerType as never, ownerId);
      const keys = new Set(declared.map((field) => field.key));
      const values: Record<string, unknown> = {};
      for (const entry of owner.fields) {
        if (entry.definition.namespace === namespace && keys.has(entry.definition.key)) values[entry.definition.key] = entry.value;
      }
      return values;
    });
  }

  async customFieldsSet(ownerType: string, ownerId: string, values: Record<string, unknown>): Promise<void> {
    return this.guard("customFieldsSet", async () => {
      const declared = this.declaredFields(ownerType);
      if (!isRecord(values)) fail("custom_fields_invalid", "values is an object keyed by field key.");
      const { setPluginCustomFieldValues } = await import("./custom-fields");
      await setPluginCustomFieldValues(this.runtime.db(), this.pluginId, declared, ownerType, ownerId, values);
    });
  }

  // ── messaging ──────────────────────────────────────────────────────────

  async messagingEmail(input: EmailInput): Promise<PluginMessageResult> {
    return this.asking("messagingEmail", "write", async (principal, undone) => {
      const { sendPluginEmail } = await import("./messaging");
      const answer = await sendPluginEmail(this.messagingContext(principal), input);
      if (answer.status !== "sent") undone(answer.status);
      return withQueued(answer);
    });
  }

  async messagingSms(input: SmsInput): Promise<PluginMessageResult> {
    return this.asking("messagingSms", "write", async (principal, undone) => {
      const { sendPluginSms } = await import("./messaging");
      const answer = await sendPluginSms(this.messagingContext(principal), input);
      if (answer.status !== "sent") undone(answer.status);
      return withQueued(answer);
    });
  }

  async messagingNotifyStaff(input: { title: string; body?: string; url?: string }): Promise<void> {
    return this.asking("messagingNotifyStaff", "write", async (principal) => {
      const { notifyPluginStaff } = await import("./messaging");
      await notifyPluginStaff(this.messagingContext(principal), input);
    });
  }

  async messagingChat(input: ChatInput): Promise<PluginMessageResult> {
    return this.asking("messagingChat", "write", async (principal, undone) => {
      const { sendPluginChat } = await import("./messaging-chat");
      const answer = await sendPluginChat(this.messagingContext(principal), input);
      if (answer.status !== "sent") undone(answer.status);
      return withQueued(answer);
    });
  }

  async messagingPush(input: PushInput): Promise<{ delivered: boolean }> {
    return this.asking("messagingPush", "write", async (principal, undone) => {
      const { pushPluginBuyer } = await import("./messaging");
      const answer = await pushPluginBuyer(this.messagingContext(principal), input);
      if (!answer.delivered) undone("undelivered");
      return answer;
    });
  }

  // ── order timeline ─────────────────────────────────────────────────────

  async timelineAdd(input: { orderId: string; kind: string; message: string; fields?: Record<string, string | number | boolean>; idempotencyKey?: string }): Promise<{ id: string }> {
    return this.asking("timelineAdd", "write", async (principal) => {
      if (!principal.permissions.has("orders.edit")) {
        fail("timeline_not_allowed", "Writing to order timelines needs the write_orders scope.");
      }
      if (!isRecord(input) || typeof input.orderId !== "string" || input.orderId.length < 1 || input.orderId.length > 128) {
        fail("timeline_invalid", "orderId is an order id.");
      }
      const declared = (this.props.authority.timeline ?? []).find((entry) => entry.kind === input.kind);
      if (!declared) fail("timeline_undeclared", `Timeline kind ${String(input.kind).slice(0, 48)} is not declared in the manifest.`);
      if (typeof input.message !== "string") fail("timeline_invalid", "message is text.");
      if (input.fields !== undefined && !isRecord(input.fields)) fail("timeline_invalid", "fields is an object.");
      const key = input.idempotencyKey;
      if (key !== undefined && (typeof key !== "string" || key.length < 1 || key.length > 200)) fail("timeline_invalid", "idempotencyKey is text of 1 to 200 characters.");
      const { addOrderAppEvent } = await import("@scalius/core/modules/orders");
      const { ValidationError, NotFoundError } = await import("@scalius/core/errors");
      try {
        const id = await addOrderAppEvent(this.runtime.db(), {
          orderId: input.orderId,
          pluginId: this.pluginId,
          appName: this.props.authority.appName ?? this.pluginId,
          kind: declared.kind,
          title: declared.title,
          message: input.message,
          ...(input.fields ? { fields: input.fields } : {}),
          ...(key ? { requestKey: key } : {}),
        });
        return { id };
      } catch (error) {
        if (error instanceof NotFoundError) fail("timeline_not_found", "The order was not found.");
        if (error instanceof ValidationError) fail("timeline_invalid", error.message);
        throw error;
      }
    });
  }

  // ── order actions (event handlers: a reaction after commit) ───────────

  /** The order's owners, or the refusal of a missing order. */
  private async orderOwners(orderId: unknown): Promise<{ id: string; customerId: string | null; accountOwnerCustomerId: string | null }> {
    if (typeof orderId !== "string" || orderId.length < 1 || orderId.length > 128) fail("orders_invalid", "orderId is an order id.");
    const [{ orders }, { and, eq, isNull }] = await Promise.all([import("@scalius/database/schema"), import("drizzle-orm")]);
    const row = await this.runtime.db().select({ id: orders.id, customerId: orders.customerId, accountOwnerCustomerId: orders.accountOwnerCustomerId })
      .from(orders).where(and(eq(orders.id, orderId), isNull(orders.deletedAt))).get();
    if (!row) fail("orders_not_found", "The order was not found.");
    return row;
  }

  async ordersHold(input: { orderId: string; reason: string }): Promise<void> {
    return this.asking("ordersHold", "write", async (principal) => {
      if (!principal.permissions.has("orders.edit")) fail("orders_not_allowed", "Holding orders needs the write_orders scope.");
      if (!isRecord(input) || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500) {
        fail("orders_invalid", "reason is text of 1 to 500 characters.");
      }
      const order = await this.orderOwners(isRecord(input) ? input.orderId : undefined);
      const { placeAppOrderHolds } = await import("@scalius/core/modules/orders");
      await placeAppOrderHolds(this.runtime.db(), order.id, [{ pluginId: this.pluginId, appName: this.props.authority.appName ?? this.pluginId, reasons: [input.reason.trim()] }]);
    });
  }

  /** The app's own hold, released as the stable `orders.release_hold` releases it (core `releaseAppOrderHold`). */
  async ordersRelease(input: { orderId: string; expectedRevision: number }): Promise<{ revision: number; replayed: boolean }> {
    return this.asking("ordersRelease", "write", async (principal) => {
      if (!principal.permissions.has("orders.change_status")) fail("orders_not_allowed", "Releasing holds needs the write_orders scope.");
      if (!isRecord(input) || typeof input.expectedRevision !== "number" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        fail("orders_invalid", "expectedRevision is the order revision you read.");
      }
      const order = await this.orderOwners(input.orderId);
      const [{ releaseAppOrderHold }, { ConflictError, NotFoundError }] = await Promise.all([
        import("@scalius/core/modules/orders"),
        import("@scalius/core/errors"),
      ]);
      const db = this.runtime.db();
      let result;
      try {
        result = await releaseAppOrderHold(db, { orderId: order.id, pluginId: this.pluginId, expectedVersion: input.expectedRevision });
      } catch (error) {
        if (error instanceof NotFoundError) fail("orders_hold_not_found", "This app placed no hold on the order.");
        if (error instanceof ConflictError) fail("orders_conflict", "The order changed since its revision was read: read it again.");
        throw error;
      }
      const { orders } = await import("@scalius/database/schema");
      const { eq } = await import("drizzle-orm");
      const row = await db.select({ version: orders.version }).from(orders).where(eq(orders.id, order.id)).get();
      if (!result.replayed) {
        // The last open hold gone: a settled order's gift cards and downloads go out now, not at the next sweep.
        const runtime = { env: await this.runtime.composedEnv(), ctx: this.runtime.ctx };
        const work = async () => {
          const { runOrderAutoFulfil } = await import("../background/auto-fulfil");
          await runOrderAutoFulfil(db, runtime.env, runtime.ctx, order.id).catch(() => undefined);
        };
        if (this.runtime.afterResponse) this.runtime.afterResponse(work);
        else this.runtime.ctx.waitUntil(work());
      }
      return { revision: row?.version ?? input.expectedRevision + 1, replayed: result.replayed };
    });
  }

  async ordersAssessRisk(input: { orderId: string; level: "low" | "medium" | "high"; reasons: string[] }): Promise<void> {
    return this.asking("ordersAssessRisk", "write", async (principal) => {
      if (!principal.permissions.has("orders.edit")) fail("orders_not_allowed", "Assessing orders needs the write_orders scope.");
      if (!isRecord(input) || (input.level !== "low" && input.level !== "medium" && input.level !== "high")) fail("orders_invalid", "level is low, medium or high.");
      const reasons = input.reasons;
      if (!Array.isArray(reasons) || reasons.length > 5 || !reasons.every((reason) => typeof reason === "string" && reason.trim() && reason.length <= 200)) {
        fail("orders_invalid", "reasons are up to five texts of 1 to 200 characters.");
      }
      const order = await this.orderOwners(input.orderId);
      const { recordAppRiskChecks } = await import("@scalius/core/modules/order-kernel");
      await recordAppRiskChecks(this.runtime.db(), order.id, [{
        pluginId: this.pluginId,
        appName: this.props.authority.appName ?? this.pluginId,
        level: input.level,
        reasons: reasons.map((reason) => reason.trim()),
      }]);
    });
  }

  async ordersRiskHistory(orderId: string): Promise<{ orders: number; cancelled: number; returnedToSender: number }> {
    return this.asking("ordersRiskHistory", "read", async (principal) => {
      if (!principal.permissions.has("orders.view")) fail("orders_not_allowed", "Reading order history needs the read_orders scope.");
      const order = await this.orderOwners(orderId);
      const { readOrderRiskHistory } = await import("@scalius/core/modules/order-kernel");
      return readOrderRiskHistory(this.runtime.db(), { orderId: order.id, customerId: order.customerId, accountOwnerCustomerId: order.accountOwnerCustomerId });
    });
  }

  // ── customer roles (the app's own, `customers.view`) ──────────────────

  private requireCustomers(principal: PluginPrincipal): void {
    if (!principal.permissions.has("customers.view")) {
      fail("customers_not_allowed", "Customer roles need the read_customers scope.");
    }
  }

  async customerRolesGrant(customerId: string, role: string, ref?: string | null): Promise<void> {
    return this.asking("customerRolesGrant", "write", async (principal) => {
      this.requireCustomers(principal);
      const { grantPluginCustomerRole } = await import("./customer-roles");
      await grantPluginCustomerRole(this.runtime.db(), this.pluginId, customerId, role, ref);
    });
  }

  async customerRolesRevoke(customerId: string, role: string): Promise<void> {
    return this.asking("customerRolesRevoke", "write", async (principal) => {
      this.requireCustomers(principal);
      const { revokePluginCustomerRole } = await import("./customer-roles");
      await revokePluginCustomerRole(this.runtime.db(), this.pluginId, customerId, role);
    });
  }

  async customerRolesList(customerId: string): Promise<PluginCustomerRoleGrant[]> {
    return this.asking("customerRolesList", "read", async (principal) => {
      this.requireCustomers(principal);
      const { listPluginCustomerRoles } = await import("./customer-roles");
      return listPluginCustomerRoles(this.runtime.db(), this.pluginId, customerId);
    });
  }

  // ── background jobs (the app's own) ───────────────────────────────────

  async jobsStart(name: string, options?: { input?: unknown; key?: string; at?: string }): Promise<{ id: string; status: PluginJob["status"] }> {
    const start = async () => {
      const { drainAfterJobStart, startPluginJob } = await import("./jobs");
      const db = this.runtime.db();
      const { job, created } = await startPluginJob(db, this.pluginId, this.props.authority.jobs ?? [], name, options);
      // Its first steps run once this response is out (a timed job's when it is due already); the minute drain continues it.
      if (created && (job.dueAt === null || Date.parse(job.dueAt) < Date.now())) {
        const runtime = { env: await this.runtime.composedEnv(), ctx: this.runtime.ctx };
        const work = () => drainAfterJobStart(db, runtime);
        if (this.runtime.afterResponse) this.runtime.afterResponse(work);
        else this.runtime.ctx.waitUntil(work());
      }
      return { id: job.id, status: job.status };
    };
    // A run of the app's own starts its jobs as it writes its records; one for a person is checked as a message is.
    if (!this.props.operator) return this.guard("jobsStart", start);
    return this.asking("jobsStart", "write", (principal) => {
      this.requireInApp(principal, "jobs_not_allowed");
      return start();
    });
  }

  async jobsGet(id: string): Promise<PluginJob | null> {
    return this.guard("jobsGet", async () => {
      const { readPluginJob } = await import("./jobs");
      return readPluginJob(this.runtime.db(), this.pluginId, id);
    });
  }

  async jobsList(options?: { name?: string; limit?: number }): Promise<PluginJob[]> {
    return this.guard("jobsList", async () => {
      const { listPluginJobs } = await import("./jobs");
      return listPluginJobs(this.runtime.db(), this.pluginId, this.props.authority.jobs ?? [], options);
    });
  }

  async jobsCancel(job: string | { name: string; key: string }): Promise<PluginJob | null> {
    return this.guard("jobsCancel", async () => {
      const { cancelPluginJob } = await import("./jobs");
      return cancelPluginJob(this.runtime.db(), this.pluginId, job);
    });
  }

  // ── files (made by the app, fetched for it, or given by staff) ─────────

  async filesCreate(input: unknown): Promise<PluginFile> {
    return this.guard("filesCreate", async () => {
      const checked = checkPluginFile(input);
      if (!checked.ok) fail("files_invalid", checked.message);
      const { file } = checked;
      const { createAppFile } = await import("@scalius/core/modules/app-files");
      const create = (source: Parameters<typeof createAppFile>[4]) => createAppFile(this.runtime.db(), this.runtime.env.BUCKET, this.pluginId, file, source);
      if (!file.from) return create(file.bytes!);
      const response = await this.request(file.from.url, { ...file.from.init, timeoutMs: MAX_IN_REQUEST_TIMEOUT_MS });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        fail("http_failed", `The address answered ${response.status}, not a file.`);
      }
      return create(chunksOf(response.body));
    });
  }

  async filesAppend(id: string, data: unknown): Promise<PluginFile> {
    return this.guard("filesAppend", async () => {
      const read = pluginFileBytes(data);
      if (!read.ok) fail("files_invalid", read.message);
      const { appendAppFile } = await import("@scalius/core/modules/app-files");
      return appendAppFile(this.runtime.db(), this.runtime.env.BUCKET, this.pluginId, id, read.bytes, this.props.step ?? null);
    });
  }

  async filesGet(id: string): Promise<PluginFile | null> {
    return this.guard("filesGet", async () => {
      const { getAppFile } = await import("@scalius/core/modules/app-files");
      return getAppFile(this.runtime.db(), this.pluginId, id);
    });
  }

  async filesRead(id: string, options?: { offset?: number; length?: number }): Promise<PluginFileSlice> {
    return this.guard("filesRead", async () => {
      const { readAppFileSlice } = await import("@scalius/core/modules/app-files");
      return readAppFileSlice(this.runtime.db(), this.runtime.env.BUCKET, this.pluginId, id, options ?? {});
    });
  }

  async filesDelete(id: string): Promise<boolean> {
    return this.guard("filesDelete", async () => {
      const { deleteAppFile } = await import("@scalius/core/modules/app-files");
      return deleteAppFile(this.runtime.db(), this.runtime.env.BUCKET, this.pluginId, id);
    });
  }

  private messagingContext(principal: PluginPrincipal) {
    this.requireInApp(principal, "messaging_not_allowed");
    // The live grant decides who `to` reaches (a revoked scope or field applies at once).
    const { messaging } = principal;
    return { pluginId: this.pluginId, approverId: principal.operator?.userId ?? principal.actorUserId, permissions: principal.permissions, recipients: messaging ?? { anyAddress: false, recipients: [] }, objects: this.props.authority.objects, runtime: this.runtime };
  }
}

/** A fetched file as it arrives; one that stops halfway fails, and is never kept as if it were whole. */
async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        return fail(timedOut ? "http_timeout" : "http_failed", timedOut ? "The file took too long to arrive." : "The file stopped arriving halfway.");
      });
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PLUGIN_HTTP_MAX_RESPONSE_BYTES) {
        await reader.cancel();
        fail("http_failed", "The response is larger than 1 MiB.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** A byte count in plain words (MiB or GiB). */
function formatBytes(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${Math.round(bytes / 1024 ** 3)} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

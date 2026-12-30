import { normalizeDiscountCode } from "@scalius/shared/discount-code";
import { OBJECT_HANDLE_PATTERN, prepareObjectData, objectDataWire, objectTypeDeclarationSchema, type ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import { APP_OBJECT_CONTACT_SCOPES, appObjectAbsent, appObjectReadOnly, appObjectWithheld, holdsContacts } from "@scalius/shared/plugins/app-object-reads";
import { customFieldsReadFields, functionClock, functionReadHop, functionReadKey, isCustomFieldsRead, isListRead, isKeyedRead, lineInputAnswers, lineInputOfKey, resolveListRead, type FunctionReadDeclaration, type FunctionReadRecord, type FunctionReads } from "@scalius/shared/plugins/function-reads";
import { recordId, recordKeyId } from "@scalius/shared/plugins/record-keys";
import { kvStorageRules, OBJECT_BATCH_MAX_OPS, objectStorageRules, PLUGIN_KV_LIST_LIMIT, type ObjectQueryPlan, type StoredTotal } from "@scalius/shared/plugins/app-storage";
import { pluginManifestGoneIssues, pluginManifestPolicyIssues } from "@scalius/shared/plugins/manifest-policy";
import { chatWindowOpen, PLUGIN_MARKETING_KEY_SECONDS, PLUGIN_MESSAGE_KEY_SECONDS, type Buyer, type Person } from "@scalius/shared/plugins/messaging";
import { defaultPriceIncrementMinor } from "@scalius/shared/currency-policy";
import { customFieldWireValue, isCustomFieldMoney, parseCustomFieldValidations, parseCustomFieldValue, type CustomFieldType } from "@scalius/shared/custom-fields";
// `@scalius/plugin-sdk/testing`: run a plugin's handlers in a unit test with
// the same runtime the platform uses (./runtime), over an in-memory bridge.
// Objects enforce the manifest the way the platform does (declared
// objects, queries through the leading fields of a declared index or an
// exact lookup on a unique set, unique indexes), refusals carry the
// platform's error codes, and every value is copied across the bridge.
// ctx.api and ctx.http answer from the callbacks you pass; messages are
// recorded, not sent, after the platform's recipient and size checks.

import {
  checkPluginFunctionOutput,
  functionUsesPaymentMethod,
  isPluginHostAllowed,
  PLUGIN_EXTENSION_RUN,
  PLUGIN_EXTENSION_SCHEMAS,
  PLUGIN_FUNCTION_SCHEMAS,
  PLUGIN_MESSAGE_ANY_SCOPE,
  PLUGIN_MESSAGE_LIMITS,
  PLUGIN_MESSAGE_RECIPIENT_RULE,
  pluginMessageProblem,
  pluginMessageTexts,
  parsePluginManifest,
  pluginHandlerInventory,
  pluginManifestWithFeatures,
  pluginScopePermissions,
  pluginSettingDefaults,
  parsePluginUiActionResult as readActionResult,
  parsePluginUiDocument as readUiDocument,
  pluginUiNodes,
  type PluginUiActionResult,
  type PluginUiDocument,
  type PluginUiJson,
  type PluginUiNode,
  type PluginUiRouteAction,
  type PluginFunctionInputDraft,
  type PluginFunctionOutput,
  type PluginFunctionPoint,
  type PluginRunPoint,
  type PluginManifest,
  type PluginManifestInput,
  type PluginSettingValue,
  type StorefrontUiSlot,
} from "@scalius/shared/plugins";
import { appChatTemplateSchema, providerOperationSchemas, type MessagingChannel } from "@scalius/shared/plugins/providers";
import {
  PLUGIN_CUSTOMER_ROLE_PATTERN,
  PLUGIN_CUSTOMER_ROLE_REF_PATTERN,
  PLUGIN_CUSTOMER_ROLES_MAX,
  type PluginCustomerRole,
  type PluginCustomerRoleGrant,
} from "@scalius/shared/plugins/customer-roles";
import {
  checkPluginJobStep,
  checkPluginJobTime,
  PLUGIN_JOB_ID_PATTERN,
  PLUGIN_JOB_INPUT_MAX_BYTES,
  PLUGIN_JOB_KEY_PATTERN,
  PLUGIN_JOB_LIST_MAX,
  PLUGIN_JOB_STEP_ATTEMPTS,
  pluginJsonBytes,
  type PluginJob,
  type PluginJobErrorCode,
} from "@scalius/shared/plugins/jobs";
import {
  mayTakeFile,
  PLUGIN_UPLOAD_LIFETIME_SECONDS,
  pluginUploadReadBounds,
  pluginUploadSlice,
  type PluginFile,
  type PluginFileType,
} from "@scalius/shared/plugins/uploads";
import { checkPluginFile, isTextFile, pluginFileBytes, pluginFileTypeProblem, pluginRouteAnswerProblem } from "@scalius/shared/plugins/app-files";
import { PLUGIN_FILE_ID_PATTERN, PLUGIN_FILE_ID_RULE } from "@scalius/shared/plugins/ids";
import { buyerUploadFilename, sniffAdminUploadType, sniffUploadType } from "@scalius/shared/buyer-uploads";
import { pageFileField, type PageFileDeclaration } from "@scalius/shared/plugins/page-files";
import { CAPACITY_LIMITS, type Capacity } from "@scalius/shared/capacity";
import { STOREFRONT_CORE_ROUTES } from "@scalius/shared/storefront-routes";
import { localizePluginSettingValues, PLUGIN_SETTING_TRANSLATIONS_KEY, type PluginSettingTranslations } from "@scalius/shared/plugins/settings-schema";
import { appLineInputsInLanguage } from "@scalius/shared/plugins/line-input-text";
import { pluginTextChain } from "@scalius/shared/plugins/manifest-text";
import { appTextIn } from "@scalius/shared/plugins/reader-text";
import type { AppLineInputDeclaration } from "@scalius/shared/line-properties";
import type { EventFacts, EventTopic } from "@scalius/shared/events";
import type { AppErrorCode } from "@scalius/shared/plugins/app-errors";
import { merchantHostRefusal } from "@scalius/shared/plugins/merchant-hosts";
import { pluginUiFormInputs, pluginUiFormSubmission, pluginUiSubmissionHosts, type PluginUiFormSubmission, type PluginUiInputDraft } from "@scalius/shared/plugins/ui-form";
import { fixtures } from "./fixtures";
import type { PluginApiCallInput, PluginApiResult, PluginEvent, PluginMessageResult, PluginRouteRequest, PluginStoreInfo } from "./context";
import {
  invokePluginDefinition,
  type PluginContextSeed,
  type PluginInvocationResult,
  type PluginLogRecord,
  type PluginRuntimeBridge,
} from "./runtime";

/**
 * The host's own checks, for tests: whether a route's or a storefront
 * extension's answer is a valid UI document of its surface
 * (`parsePluginUiDocument(value, "buyer")`), which routes its buttons and
 * forms call, and how an admin action's answer is read.
 */
export {
  parsePluginUiActionResult,
  parsePluginUiDocument,
  pluginUiActions,
  pluginUiNodes,
  pluginUiRouteActions,
  sanitizePluginHead,
} from "@scalius/shared/plugins";
/**
 * The dashboard's own form logic: an admin form's inputs with the
 * `visibleWhen` conditions over them, whether a condition holds, and what the
 * form sends from staff's answers (`submitForm` runs it for you).
 */
export {
  checkInputDraft,
  inputDraftToJson,
  pluginUiConditionHolds,
  pluginUiFormInputs,
  pluginUiFormSubmission,
  type PluginUiFormInput,
  type PluginUiFormSubmission,
  type PluginUiInputDraft,
  type PluginUiInputProblem,
} from "@scalius/shared/plugins/ui-form";
export { fixtures } from "./fixtures";
export { createDeviceTestHarness, type DeviceTestCall } from "./device-testing";
export { createPixelTestHarness, type PixelTestHarnessOptions, type PixelTestRequest } from "./pixel-testing";
export { createScreenTestHarness, type ScreenTestCall, type ScreenTestHarnessOptions } from "./screen-testing";
export {
  contractSchemaIssue,
  createContractApi,
  stableContract,
  type ContractApi,
  type ContractApiOptions,
  type ContractCall,
  type ContractHandler,
  type StableContract,
  type StableContractOperation,
} from "./testing-contract";
export { sample, type SampleOverrides, type SampleRepresentationType } from "./testing-sample";

export interface PluginTestHarnessOptions {
  settings?: Record<string, PluginSettingValue>;
  /**
   * The merchant's translatable settings in other store languages
   * (`<language>` → `<key>` → text), as the settings form saves them: a
   * function run reads them in its `input.language`, then `defaultLanguage`,
   * then the setting's own value, as the platform does.
   */
  settingTranslations?: PluginSettingTranslations;
  /** The store's default language (default `en`): where a translatable setting falls back. */
  defaultLanguage?: string;
  /**
   * The store's capacity, whose per-app limits the harness enforces as the
   * platform does (`@scalius/shared/capacity`): platform calls per run
   * (every `ctx.*` call, `ctx.api.call` and `ctx.http.fetch` included; 50 at
   * `small`, 1,000 at `standard`), refused past the limit with `quota_subrequests`
   * and counted as a breach, and `ctx.api.call` and `ctx.http.fetch` at most
   * `callsPerMinute` a minute each (`rate_limited`). Default `small`, the default
   * deploy: an app that passes its tests here runs on every store.
   */
  capacity?: Capacity;
  /** The harness's clock in milliseconds, for the per-minute limits (default `Date.now`): advance it to let a minute pass. */
  clock?: () => number;
  /**
   * The buyer's language every function run hears (`input.language`, a BCP
   * 47 tag), as the platform sends the order's or quote's presence language:
   * default `en`. An input's own `language` wins.
   */
  language?: string;
  /**
   * The app's features that are on (`manifest.features`); by default every
   * declared one. An off feature's providers, routes, jobs, events, settings,
   * scopes and hosts do not exist, as on the platform.
   */
  features?: string[];
  store?: Partial<PluginStoreInfo>;
  /**
   * The other apps in the store whose records yours reads (`readAppObjects`),
   * by full name: the type as that app's manifest declares it, and its records
   * by id. A type you name and leave out here answers `object_not_found`, as in
   * a store without that app: test that too.
   */
  appObjects?: Record<string, { type: NonNullable<PluginManifestInput["objects"]>[string]; records?: Record<string, Record<string, unknown>> }>;
  /** Hosts the store owner agreed to already (`merchantHosts: true`): `["hooks.example.com"]`. */
  merchantHosts?: string[];
  /**
   * Answers `ctx.api.call`; by default every operation is unknown (404).
   * Pass `createContractApi({ handlers })` to get the platform's refusals
   * for calls the stable app API would refuse. `call.scopes` are the
   * app's granted scopes (the manifest's, with the features that are on).
   */
  api?: (operation: string, input: PluginApiCallInput | undefined, call: { scopes: readonly string[] }) => PluginApiResult | Promise<PluginApiResult>;
  /** Answers `ctx.orders.riskHistory`; by default a buyer with no earlier orders. */
  riskHistory?: (orderId: string) => { orders: number; cancelled: number; returnedToSender: number; delivered?: number; open?: number };
  /**
   * The store's staff email addresses: `ctx.messaging.email({ to: { address } })` reaches
   * them without a recipient field or `send_messages_any`. Default none.
   */
  staff?: string[];
  /** Answers `ctx.http.fetch` for allowed hosts; by default nothing is reachable. */
  fetch?: (url: string, init: unknown) => { status: number; headers?: Record<string, string>; body: string } | Promise<{ status: number; headers?: Record<string, string>; body: string }>;
  /**
   * The store's live customers: `ctx.customers.roles.grant` to any other id
   * is refused with `customers_not_found`, as for a missing or deleted
   * customer on the platform. By default every id is a live customer.
   */
  customers?: string[];
  /**
   * The customers subscribed to marketing, by channel, and the orders whose
   * customer is. A `marketing: true`
   * email or SMS to anyone else answers `refused` and sends
   * nothing, as on the platform (consent is per customer and channel). By
   * default every customer is subscribed on every channel. A chat's marketing goes by `whatsapp`.
   */
  subscribed?: { email?: string[]; sms?: string[]; whatsapp?: string[] };
  /**
   * When a customer (or an order's buyer) last wrote in a chat, by their id: free words go for 24 hours
   * after it, as on the platform. By default nobody wrote, so only a `template` goes.
   */
  chats?: Record<string, { channel: MessagingChannel; wroteAt: string }>;
  /**
   * Ids of orders never placed (a checkout that waits for its payment, or ended
   * without it) and of customers known only from one: a message to them answers
   * `no_contact` and a push `delivered: false`, as on the platform. Marketing
   * goes by consent all the same.
   */
  neverOrdered?: string[];
  /**
   * Answers an email, SMS or chat message the platform would refuse (quiet hours, the
   * week's limit, a provider that is down, an order with `nothing_to_pay`): `{ status: "later", reason, at }`.
   * Return nothing to let it go. A refused message is not in `harness.sent`.
   */
  refuseMessage?: (channel: "email" | "sms" | "chat", input: { to: Person; marketing?: boolean; payLink?: string; idempotencyKey?: string }) => PluginMessageResult | undefined | void;
}

/** One `harness.runJob` / `harness.jobStep` step: the run and the job after it. */
export interface PluginJobTestStep {
  result: PluginInvocationResult;
  job: PluginJob;
}

/** A route request as a test writes it: `customer.roles` defaults to the roles the app granted in the harness. */
export type PluginRouteTestRequest = Partial<Omit<PluginRouteRequest, "customer">> & {
  customer?: { id: string; roles?: PluginCustomerRole[] } | null;
};

/** The files a form brings its route, by the field it declares (`routes.public[].files`): their bytes, and the name the browser says. */
export type PluginRouteTestUploads = Record<string, ReadonlyArray<{ content: string | Uint8Array; filename?: string }>>;

/** `adminUi`'s result: the route's run and the admin UI document it answered, checked as the dashboard checks it. */
export type PluginAdminUiTestResult = PluginInvocationResult & {
  document: PluginUiDocument;
  /** The document's nodes of one type, depth first (`nodes("chart")`). */
  nodes: <T extends PluginUiNode["type"]>(type: T) => Array<Extract<PluginUiNode, { type: T }>>;
};

/** `submitForm`'s result: what the dashboard would send, and the app's answer when it sent it. */
export type PluginFormTestResult = PluginUiFormSubmission & {
  /** The request body the dashboard sent, or null when a shown input has a problem and nothing was sent. */
  sent: Record<string, unknown> | null;
  /** The route's run, or null when nothing was sent. */
  run: PluginInvocationResult | null;
  /** The answer as the dashboard reads it (`parsePluginUiActionResult`); empty when nothing was sent. */
  result: PluginUiActionResult;
};

/** `pressAction`'s result: the body the dashboard sent, the route's run and its answer as the dashboard reads it. */
export interface PluginActionTestResult {
  sent: Record<string, unknown>;
  run: PluginInvocationResult;
  result: PluginUiActionResult;
}

/** `harness.fn`'s result: the checked answer, or the host's refusal (`function_invalid_output`). */
export type PluginFunctionTestResult<P extends PluginRunPoint> = Omit<PluginInvocationResult, "value"> & { value: PluginFunctionOutput<P> | null };

function refuse(code: AppErrorCode, message: string): never {
  throw new Error(`[${code}] ${message}`);
}

// What the platform's own stores check, told to refuse in this kit's way.
const {
  requireRecordId, requireRecord, recordIndexColumns, recordTotals, storedWhere, planQuery, planList, planTotals, addTotals, encodeCursor, decodeCursor,
} = objectStorageRules(refuse);
const { requireKvKey, requireKvPrefix, requireKvRevision, requireKvValue, requireKvTtl } = kvStorageRules(refuse);

const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const copy = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

type RefundQuestion = { idempotencyKey: string; providerRef?: string; secondaryRef?: string | null };
type RefundAnswer = { refundId?: string; providerRefundId?: string };

export function createPluginTestHarness(module: unknown, options: PluginTestHarnessOptions = {}) {
  const definition = (module as { default?: { manifest?: unknown } })?.default ?? (module as { manifest?: unknown });
  const parsed = parsePluginManifest(definition?.manifest);
  if (!parsed.ok) throw new Error(`Invalid manifest: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  // What an install would refuse beyond the structure (manifest-policy.ts): object patterns, buyer words.
  const policyIssues = [...pluginManifestPolicyIssues(parsed.manifest), ...pluginManifestGoneIssues(parsed.manifest)];
  if (policyIssues.length > 0) throw new Error(`Invalid manifest: ${policyIssues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  const declared: PluginManifest = parsed.manifest;
  const features = options.features ?? declared.features.map((feature) => feature.id);
  const manifest: PluginManifest = pluginManifestWithFeatures(declared, features);
  const records = new Map<string, Map<string, Record<string, unknown>>>(Object.keys(manifest.objects).map((name) => [name, new Map()]));
  // Another app's types beside its own: read as the platform reads them (apps/api/src/plugins/bridge.ts).
  const types: Record<string, ObjectTypeDeclaration> = { ...manifest.objects };
  const contacts = APP_OBJECT_CONTACT_SCOPES.every((scope) => manifest.scopes.includes(scope));
  const appRecords = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [name, { type, records: kept = {} }] of Object.entries(options.appObjects ?? {})) {
    if (!manifest.readAppObjects?.includes(name)) throw new Error(`appObjects: name "${name}" in the manifest's readAppObjects, or leave it out here.`);
    const declaration = objectTypeDeclarationSchema.parse(type);
    // The other app keeps it to itself: as if it were not there.
    if (declaration.admin === undefined || declaration.admin === "none") continue;
    types[name] = declaration;
    appRecords.set(name, new Map(Object.entries(kept)));
  }
  const merchantHosts = new Set(options.merchantHosts ?? []);
  const metadata = new Map<string, { handle: string | null; status: "active" | "draft" | "published" }>();
  const codec = { decimalPlaces: options.store?.decimalPlaces ?? 2, currencyCode: options.store?.currency ?? "BDT" };
  const defaultStatus = (name: string) => types[name]!.storefront ? "draft" as const : "active" as const;
  // Records are kept in the wire form every read returns (money as `{ amountMinor, currency }`), so `harness.records` shows what `ctx.objects` reads.
  const wire = (name: string, data: Record<string, unknown>) => objectDataWire(types[name]!, data, codec);
  /** A record as the platform keeps it, also one a test set directly: money in minor units, dates in one spelling. */
  const stored = (name: string, data: Record<string, unknown>): Record<string, unknown> => {
    const checked = prepareObjectData(types[name]!, data, codec, "draft");
    return checked.ok ? checked.data : data;
  };
  /** The records a plan finds, each with its place in the plan's order. */
  const found = (name: string, plan: ObjectQueryPlan, direction?: string) => {
    const sign = direction === "desc" ? -1 : 1;
    return [...object(name)].flatMap(([id, data]) => {
      const at = plan.column ? recordIndexColumns(types[name]!, stored(name, data))[plan.column] : "";
      const matches = !plan.column || (at !== null && at !== undefined && (plan.equals !== null ? at === plan.equals : at >= plan.range!.gte && at < plan.range!.lt));
      return matches ? [{ id, data, sort: plan.ordered ? at! : "" }] : [];
    }).sort((left, right) => sign * (byText(left.sort, right.sort) || byText(left.id, right.id)));
  };
  /** Every refund id a payment provider gave, and the refund (its idempotency key) it named. */
  const refundIds = new Map<string, string>();
  /** A refund's own id tells it from every other: one that names the payment or another refund tells nothing. */
  const repeatedRefundId = (providerId: string, operation: string, asked: RefundQuestion, answer: RefundAnswer): { path: string; message: string } | null => {
    const path = operation === "refund" ? "refundId" : "providerRefundId";
    const id = operation === "refund" ? answer.refundId : operation === "refundStatus" ? answer.providerRefundId : undefined;
    if (!id) return null;
    if (id === asked.providerRef || id === asked.secondaryRef) return { path, message: `"${id}" is the payment's own reference; answer the refund's id, or leave it out` };
    const key = JSON.stringify([providerId, id]);
    if ((refundIds.get(key) ?? asked.idempotencyKey) !== asked.idempotencyKey) return { path, message: `"${id}" already names another refund; answer each refund's own id, or leave it out` };
    refundIds.set(key, asked.idempotencyKey);
    return null;
  };
  const kv = new Map<string, unknown>();
  // Revisions, as the platform keeps them: every write advances one.
  const revisions = new Map<string, number>();
  const kvRevisions = new Map<string, number>();
  /** When an entry set with `ttlSeconds` ends, in whole seconds as the platform keeps it. */
  const kvExpiry = new Map<string, number>();
  /** The live entry's revision, or null; an expired entry goes, as the platform reads it. */
  const kvLive = (key: string): number | null => {
    if ((kvExpiry.get(key) ?? Infinity) <= Math.floor(clock() / 1000)) dropKv(key);
    return kv.has(key) ? kvRevisions.get(key) ?? 1 : null;
  };
  const dropKv = (key: string) => {
    for (const map of [kv, kvRevisions, kvExpiry]) map.delete(key);
  };
  const revisionKey = (name: string, id: string) => `${name}\u0000${id}`;
  const customFields = new Map<string, Record<string, unknown>>();
  const logs: PluginLogRecord[] = [];
  /** When each message's idempotency key ends, by channel and key. */
  const messageKeys = new Map<string, number>();
  const sent = { emails: [] as unknown[], sms: [] as unknown[], chats: [] as unknown[], notices: [] as unknown[], pushes: [] as unknown[], timeline: [] as unknown[], holds: [] as unknown[], releases: [] as unknown[], risks: [] as unknown[] };
  /** Customer roles the app granted, by customer id then role (the platform keeps them per app). */
  const roles = new Map<string, Map<string, { ref: string | null; grantedAt: string }>>();
  const liveCustomers = options.customers ? new Set(options.customers) : null;
  const rolesOf = (customerId: string): PluginCustomerRole[] => [...(roles.get(customerId) ?? new Map<string, { ref: string | null }>())]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([role, entry]) => ({ role, ref: entry.ref }));
  /** Background jobs the app started, by id (`runJob` and `jobStep` run their steps). */
  type TestJob = { id: string; name: string; input: unknown; state: unknown; status: PluginJob["status"]; done: number; total: number; message: string | null; error: string | null; steps: number; attempts: number; dueAt: number | null; key: string | null; createdAt: string; updatedAt: string; finishedAt: string | null };
  const jobs = new Map<string, TestJob>();
  let jobSerial = 0;
  /** The app's files by id: those staff gave its admin forms (`harness.upload`) and those it made (`ctx.files.create`); `ctx.files` reads them as the host does. */
  type TestFile = { id: string; bytes: Uint8Array; name: string; mediaType: PluginFileType; route: string | null; givenBy?: PluginFile["givenBy"]; createdAtMs: number; ttlSeconds: number; written?: { step: string; run: number; before: number } };
  const files = new Map<string, TestFile>();
  const addFile = (prefix: "bup" | "fil", file: Omit<TestFile, "id" | "createdAtMs">): PluginFile => {
    fileSerial += 1;
    const made = { ...file, id: `${prefix}_${fileSerial.toString(36).padStart(24, "0")}`, createdAtMs: clock() };
    files.set(made.id, made);
    return fileView(made);
  };
  let fileSerial = 0;
  /** The job step that runs now: one run again drops what its run before wrote to a file. */
  let fileRuns = 0;
  let fileStep: { step: string; run: number } | null = null;
  const fileView = (file: TestFile): PluginFile => ({
    id: file.id, name: file.name, mediaType: file.mediaType, sizeBytes: file.bytes.byteLength, route: file.route, givenBy: file.givenBy ?? null,
    createdAt: new Date(file.createdAtMs).toISOString(),
    expiresAt: new Date(file.createdAtMs + file.ttlSeconds * 1000).toISOString(),
  });
  /** The app's live file (an ended one reads as gone, as after the platform's sweep). */
  const liveFile = (id: unknown): TestFile | null => {
    if (typeof id !== "string" || !PLUGIN_FILE_ID_PATTERN.test(id)) refuse("files_invalid", PLUGIN_FILE_ID_RULE);
    const file = files.get(id);
    if (!file) return null;
    if (clock() >= file.createdAtMs + file.ttlSeconds * 1000) {
      files.delete(id);
      return null;
    }
    return file;
  };
  /** What a form brought its page, kept as the store keeps it: all of it, or an error naming the refusal the buyer is told (the app never runs then). */
  const givePageFiles = (route: string, fields: readonly PageFileDeclaration[], person: NonNullable<PluginFile["givenBy"]>, given: PluginRouteTestUploads): Record<string, PluginFile[]> => {
    const { maxBytes: formBytes, stagedPerVisitor, pageBytesPerPerson } = CAPACITY_LIMITS[options.capacity ?? "small"].uploads;
    const unknown = Object.keys(given).find((key) => !fields.some((field) => field.key === key));
    if (unknown !== undefined) throw new Error(`public/${route} declares no file field ${unknown}: the store leaves its files out.`);
    const read = fields.map((declared) => {
      const field = pageFileField(declared, CAPACITY_LIMITS[options.capacity ?? "small"]);
      const files = (given[field.key] ?? []).map(({ content, filename }) => {
        const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content.slice();
        if (bytes.byteLength > field.maxBytes) throw new Error(`upload_too_large: ${field.key} takes files of ${field.maxBytes} bytes or smaller.`);
        const mediaType = sniffUploadType(bytes);
        if (!mediaType || !field.accept.includes(mediaType)) throw new Error(`upload_type_not_accepted: ${field.key} takes ${field.accept.join(", ")}, by the bytes.`);
        return { bytes, mediaType, name: buyerUploadFilename(filename ?? "file", mediaType), route, givenBy: person, ttlSeconds: field.ttlSeconds };
      });
      if (files.length > field.maxFiles) throw new Error(`upload_too_many: ${field.key} takes ${field.maxFiles} files at most.`);
      return [field.key, files] as const;
    });
    const all = read.flatMap(([, files]) => files);
    const sizeOf = (some: ReadonlyArray<{ bytes: Uint8Array }>) => some.reduce((total, file) => total + file.bytes.byteLength, 0);
    if (sizeOf(all) > formBytes) throw new Error(`payload_too_large: a form's files are ${formBytes} bytes or smaller together.`);
    const samePerson = (other: PluginFile["givenBy"]) => Boolean(other) && (person.customerId ? other!.customerId === person.customerId : other!.customerId === null && other!.orderId === person.orderId);
    const waiting = [...files.keys()].flatMap((id) => liveFile(id) ?? []).filter((file) => samePerson(file.givenBy));
    if (waiting.length + all.length > stagedPerVisitor || sizeOf(waiting) + sizeOf(all) > pageBytesPerPerson) {
      throw new Error("uploads_pending: this person has as many files waiting with the app as the store keeps. Delete those you are done with (ctx.files.delete).");
    }
    return Object.fromEntries(read.map(([key, some]) => [key, some.map((file) => addFile("bup", file))]));
  };
  const requireFile = (id: unknown): TestFile => liveFile(id) ?? refuse("files_not_found", "The file was not found: it was deleted, it ended, or it is not this app's.");
  const withinFileSize = (bytes: number) => {
    if (bytes > caps.fileBytes) refuse("files_invalid", `The file is larger than the ${caps.fileBytes / 1024 ** 2} MiB an app's file may be on this store.`);
  };
  const jobWaits = (job: TestJob) => job.status === "running" && job.dueAt !== null;
  const jobDueIso = (job: TestJob) => (job.dueAt === null ? null : new Date(job.dueAt * 1000).toISOString());
  /** Whether a drain would run the job's next step now, by the harness's clock. */
  const jobIsDue = (job: TestJob) => job.status === "running" && (job.dueAt === null || clock() >= job.dueAt * 1000);
  const jobView = (job: TestJob): PluginJob => ({
    id: job.id, name: job.name, status: jobWaits(job) ? "waiting" : job.status, progress: { done: job.done, total: job.total }, message: job.message, error: job.error,
    steps: job.steps, dueAt: jobWaits(job) ? jobDueIso(job) : null, createdAt: job.createdAt, updatedAt: job.updatedAt, finishedAt: job.finishedAt,
  });
  const finishJob = (job: TestJob, status: "done" | "failed", error: PluginJobErrorCode | null) => {
    job.status = status;
    job.error = error;
    job.finishedAt = job.updatedAt = new Date().toISOString();
  };
  const customerIdOf = (value: unknown): string => {
    if (typeof value !== "string" || value.length < 1 || value.length > 128) refuse("customers_invalid", "customerId is a customer id.");
    return value;
  };
  const roleOf = (value: unknown): string => {
    if (typeof value !== "string" || !PLUGIN_CUSTOMER_ROLE_PATTERN.test(value)) refuse("customers_invalid", "role is a lower-case letter, then up to 31 lower-case letters, digits, _ or -.");
    return value;
  };
  const requireCustomers = () => {
    if (!permissions.has("customers.view")) refuse("customers_not_allowed", "Customer roles need the read_customers scope.");
  };

  /** Another app's records, or its refusal: a type that holds contacts opens with both scopes. */
  const openAppRecords = (name: string) => {
    if (appRecords.has(name) && !contacts && holdsContacts(types[name]!)) refuse("object_forbidden", appObjectWithheld(name));
    return appRecords.get(name);
  };
  const isAppObject = (name: unknown) => typeof name === "string" && manifest.readAppObjects?.includes(name) === true;
  const object = (name: string) => records.get(name) ?? openAppRecords(name) ?? (isAppObject(name)
    ? refuse("object_not_found", appObjectAbsent(name))
    : refuse("object_undeclared_type", `Object type "${name}" is not declared in the manifest.`));

  // The store's per-app limits, enforced on every run as the host's bridge does.
  const caps = CAPACITY_LIMITS[options.capacity ?? "small"].plugins;
  const clock = options.clock ?? Date.now;
  /** Limit breaches the app caused (the platform stops an app after `breachesBeforeStop` in an hour). */
  const breaches: Array<{ kind: "subrequests"; at: number }> = [];
  /** `ctx.api.call` and `ctx.http.fetch`: `callsPerMinute` each. */
  const recent: Record<"api" | "http", number[]> = { api: [], http: [] };
  const withinRate = (purpose: "api" | "http") => {
    const now = clock();
    recent[purpose] = recent[purpose].filter((at) => now - at < 60_000);
    if (recent[purpose].length >= caps.callsPerMinute) return false;
    recent[purpose].push(now);
    return true;
  };
  /** One run's bridge: every call counts, as the host counts it (apps/api/src/plugins/bridge.ts `guard`). */
  const metered = (base: PluginRuntimeBridge): PluginRuntimeBridge => {
    let calls = 0;
    const counted: Record<string, unknown> = {};
    for (const [name, method] of Object.entries(base) as Array<[string, unknown]>) {
      if (typeof method !== "function") { counted[name] = method; continue; }
      counted[name] = async (...args: unknown[]) => {
        calls += 1;
        if (calls > caps.subrequests) {
          breaches.push({ kind: "subrequests", at: clock() });
          refuse("quota_subrequests", `More than ${caps.subrequests} platform calls in one run.`);
        }
        if (name === "apiCall" && !withinRate("api")) {
          return { ok: false, status: 429, data: null, error: { code: "rate_limited", message: `Over ${caps.callsPerMinute} calls a minute; try again in a minute.`, details: { retryAfterSeconds: 60 } } } satisfies PluginApiResult;
        }
        if (name === "httpFetch" && !withinRate("http")) refuse("rate_limited", `Over ${caps.callsPerMinute} outbound requests a minute; try again in a minute.`);
        return (method as (...callArgs: unknown[]) => unknown)(...args);
      };
    }
    return counted as unknown as PluginRuntimeBridge;
  };

  const permissions = pluginScopePermissions(manifest.scopes);
  const staff = new Set((options.staff ?? []).map((email) => email.trim().toLowerCase()));
  /** Whom an address reaches (apps/api/src/plugins/messaging.ts): any address, staff email, or a declared recipient field's value. */
  const recipientAllowed = (channel: "email" | "sms", to: string) => {
    if ((manifest.scopes as readonly string[]).includes(PLUGIN_MESSAGE_ANY_SCOPE)) return true;
    if (channel === "email" && staff.has(to.toLowerCase())) return true;
    return manifest.messaging.recipients.some(({ object: type, field }) => [...(records.get(type)?.values() ?? [])].some((data) => data[field] === to));
  };
  /** Whom a message names, by the platform's own check. */
  const checkPerson = (input: unknown, channel: "email" | "sms" | "push" | "chat") => {
    const problem = pluginMessageProblem(channel, (input ?? {}) as Record<string, unknown>, {
      customers: permissions.has("customers.view"), orders: permissions.has("orders.view"), marketing: permissions.has("marketing.send"),
    });
    if (problem) refuse(problem.code, problem.message);
  };
  const checkTexts = (input: unknown, channel: "email" | "sms" | "push" | "chat") => {
    const read = pluginMessageTexts(channel, (input ?? {}) as Record<string, unknown>);
    if ("problem" in read) refuse("messaging_invalid", read.problem);
  };
  const checkMessage = (input: unknown, channel: "email" | "sms" | "chat") => {
    checkTexts(input, channel);
    checkPerson(input, channel);
    const { to } = input as { to: Person };
    if (channel !== "chat" && "address" in to && !recipientAllowed(channel, to.address.trim())) refuse("messaging_recipient_not_allowed", PLUGIN_MESSAGE_RECIPIENT_RULE);
  };

  /** What of a chat message may go (apps/api/src/plugins/messaging-chat.ts): the words while the window is open, else the WhatsApp template. */
  const chatRoute = (input: unknown): { goes: { channel: MessagingChannel; as: "text" | "template" } } | { refused: PluginMessageResult } => {
    const { to, text, template, channel: only, marketing } = input as { to: Buyer; text?: unknown; template?: unknown; channel?: MessagingChannel; marketing?: boolean };
    if (text === undefined && template === undefined) refuse("messaging_invalid", "Give text, a template, or both: text goes within 24 hours of the buyer's last message, the template after it.");
    if (template !== undefined) {
      const named = appChatTemplateSchema.safeParse(template);
      if (!named.success) refuse("messaging_invalid", `template: ${named.error.issues[0]?.message}`);
      if (text === undefined && only !== undefined && only !== "whatsapp") refuse("messaging_invalid", "Only WhatsApp takes a template: give text for this channel.");
    }
    const elsewhere = only !== undefined && only !== "whatsapp";
    if (marketing === true && elsewhere) return { refused: { status: "refused", reason: "no_consent" } };
    const wrote = options.chats?.["order" in to ? to.order : to.customer];
    const thread = wrote && (only === undefined ? marketing !== true || wrote.channel === "whatsapp" : wrote.channel === only) ? wrote : undefined;
    if (text !== undefined && thread && chatWindowOpen(thread.channel, Date.parse(thread.wroteAt) / 1000, clock() / 1000)) return { goes: { channel: thread.channel, as: "text" } };
    if (template !== undefined && !elsewhere) return { goes: { channel: "whatsapp", as: "template" } };
    return { refused: { status: "refused", reason: elsewhere && !thread ? "no_contact" : "window_closed" } };
  };

  const neverOrdered = (input: unknown) => Object.values((input as { to: Person }).to).some((id) => options.neverOrdered?.includes(id));
  const daysMessages = new Map<string, number[]>();
  /** One email, SMS or chat message as the platform answers it: once per key, to a subscriber when it is marketing, unless the test refuses it. */
  const sendMessage = (channel: "email" | "sms" | "chat", input: unknown, outbox: unknown[]): PluginMessageResult => {
    checkMessage(input, channel);
    const route = channel === "chat" ? chatRoute(input) : null;
    const { idempotencyKey: key, marketing } = input as { idempotencyKey?: unknown; marketing?: unknown };
    const kept = `${channel}:${key}`;
    if (key !== undefined) {
      if (typeof key !== "string" || !/^[\x20-\x7E]{8,200}$/u.test(key)) refuse("messaging_invalid", "idempotencyKey is 8 to 200 printable characters.");
      // A repeat answers the first outcome and sends nothing.
      if ((messageKeys.get(kept) ?? 0) > clock()) return { status: "sent", duplicate: true };
    }
    if (!consented(input, channel)) return { status: "refused", reason: "no_consent" };
    if (marketing !== true && neverOrdered(input)) return { status: "refused", reason: "no_contact" };
    if (route && "refused" in route) return route.refused;
    const refused = options.refuseMessage?.(channel, copy(input) as Parameters<NonNullable<typeof options.refuseMessage>>[1]);
    if (refused) return refused;
    const { to } = input as { to: Person };
    if (marketing !== true && !("address" in to && staff.has(to.address.trim().toLowerCase()))) {
      // The platform counts by the address behind `to`; a test knows only its name here.
      const person = JSON.stringify(to);
      const day = (daysMessages.get(person) ?? []).filter((at) => at > clock() - 86_400_000);
      if (day.length >= PLUGIN_MESSAGE_LIMITS.personPerDay) return { status: "later", reason: "limit", at: new Date(day[0]! + 86_400_000).toISOString() };
      daysMessages.set(person, [...day, clock()]);
    }
    if (key !== undefined) messageKeys.set(kept, clock() + (marketing === true ? PLUGIN_MARKETING_KEY_SECONDS : PLUGIN_MESSAGE_KEY_SECONDS) * 1000);
    outbox.push(route ? { ...(copy(input) as object), went: route.goes } : copy(input));
    return { status: "sent" };
  };

  /** A marketing message goes out only to a customer subscribed on its channel (apps/api/src/plugins/messaging.ts). */
  const consented = (input: unknown, channel: "email" | "sms" | "chat") => {
    const { marketing, to } = input as { marketing?: boolean; to: Buyer };
    if (marketing !== true) return true;
    const list = options.subscribed?.[channel === "chat" ? "whatsapp" : channel];
    return list === undefined || list.includes("order" in to ? to.order : to.customer);
  };

  /** Why no request of the app goes to this https address, or null. */
  const hostRefusal = (url: string): string | null => {
    const { hostname, port } = new URL(url);
    return isPluginHostAllowed(hostname, manifest.allowedHosts, port) || (manifest.merchantHosts && isPluginHostAllowed(hostname, [...merchantHosts], port))
      ? null : merchantHostRefusal(port ? `${hostname}:${port}` : hostname, manifest.merchantHosts === true);
  };
  /** The store fetches a buyer's photo under the app's own approval. */
  const unreachable = (url: string) => {
    const message = hostRefusal(url);
    return message ? { path: "url", message } : null;
  };

  const bridge: PluginRuntimeBridge = {
    apiCall: async (operation, input) => copy(options.api
      ? await options.api(operation, input as PluginApiCallInput | undefined, { scopes: [...manifest.scopes] })
      : { ok: false, status: 404, data: null, error: { code: "api_unknown_operation", message: `Unknown operation ${operation}.` } }),
    objectsGet: async (name, id) => {
      const data = object(name).get(requireRecordId(id));
      return data ? copy({ data: data, revision: revisions.get(revisionKey(name, id)) ?? 1, ...(metadata.get(revisionKey(name, id)) ?? { handle: null, status: defaultStatus(name) }) }) : null;
    },
    objectsGetByHandle: async (name, handle) => {
      for (const [id, data] of object(name)) {
        if (metadata.get(revisionKey(name, id))?.handle === handle) {
          return copy({ id, data: data, revision: revisions.get(revisionKey(name, id)) ?? 1, ...metadata.get(revisionKey(name, id))! });
        }
      }
      return null;
    },
    // All-or-nothing, as one platform batch: every condition and unique index
    // is checked against the state the whole batch leaves before anything changes.
    objectsWrite: async (operations) => {
      if (!Array.isArray(operations) || operations.length < 1 || operations.length > OBJECT_BATCH_MAX_OPS) refuse("object_invalid_batch", `A batch has 1 to ${OBJECT_BATCH_MAX_OPS} operations.`);
      const staged = new Map([...records].map(([name, store]) => [name, new Map(store)]));
      const stagedMetadata = new Map(metadata);
      const seen = new Set<string>();
      // Whether each record existed before the batch: a record a test set directly reads as revision 1.
      const touched: Array<{ name: string; id: string; written: boolean; existed: boolean }> = [];
      for (const operation of operations as Array<Record<string, unknown>>) {
        const { op, object: name, id, expectedRevision } = operation as { op?: unknown; object: string; id: string; expectedRevision?: unknown };
        if (op !== "put" && op !== "delete" && op !== "check") refuse("object_invalid_batch", "Each operation is a put, delete or check.");
        if (isAppObject(name)) refuse("object_read_only", appObjectReadOnly(name));
        const store = staged.get(name) ?? refuse("object_undeclared_type", `Object type "${name}" is not declared in the manifest.`);
        requireRecordId(id);
        if (seen.has(revisionKey(name, id))) refuse("object_invalid_batch", "A batch writes each record once.");
        seen.add(revisionKey(name, id));
        if (expectedRevision !== undefined || op === "check") {
          if (expectedRevision !== null && !(typeof expectedRevision === "number" && Number.isSafeInteger(expectedRevision) && expectedRevision >= 1)) {
            refuse("object_invalid_batch", "expectedRevision is a revision you read, or null for a record that must not exist.");
          }
          const current = records.get(name)!.has(id) ? revisions.get(revisionKey(name, id)) ?? 1 : null;
          if (current !== expectedRevision) refuse("object_conflict", `${name}/${id} changed since it was read (or exists when it must not): read it again and retry.`);
        }
        if (op === "check") {
          touched.push({ name, id, written: false, existed: records.get(name)!.has(id) });
        } else if (op === "delete") {
          store.delete(id);
          stagedMetadata.delete(revisionKey(name, id));
          touched.push({ name, id, written: false, existed: records.get(name)!.has(id) });
        } else {
          const record = requireRecord(operation.record).data;
          const previous = stagedMetadata.get(revisionKey(name, id));
          const handle = operation.handle === undefined ? previous?.handle ?? null : operation.handle;
          const status = operation.status === undefined ? previous?.status ?? defaultStatus(name) : operation.status;
          if (operation.handle !== undefined && (!types[name]!.handle || (handle !== null && (typeof handle !== "string" || !OBJECT_HANDLE_PATTERN.test(handle))))) refuse("object_invalid", "This object does not accept that handle.");
          if (status !== "active" && status !== "draft" && status !== "published") refuse("object_invalid", "Status is active, draft or published.");
          if (types[name]!.storefront ? status === "active" : status !== "active") refuse("object_invalid", "Only storefront objects have draft or published status.");
          stagedMetadata.set(revisionKey(name, id), { handle, status } as { handle: string | null; status: "active" | "draft" | "published" });
          const checked = prepareObjectData(types[name]!, record, codec, status as "active" | "draft" | "published");
          if (!checked.ok) refuse("object_invalid", checked.issues.map((issue) => `${issue.key}: ${issue.message}`).join("; "));
          const { data } = requireRecord(checked.data);
          recordIndexColumns(types[name]!, data);
          recordTotals(types[name]!, data);
          store.set(id, wire(name, checked.data));
          touched.push({ name, id, written: true, existed: records.get(name)!.has(id) });
        }
      }
      for (const [name, store] of staged) {
        const handles = new Set<string>();
        for (const id of store.keys()) {
          const handle = stagedMetadata.get(revisionKey(name, id))?.handle;
          if (handle && handles.has(handle)) refuse("object_unique_violation", "Another record already has this handle.");
          if (handle) handles.add(handle);
        }
        const taken = new Set<string>();
        for (const data of store.values()) {
          const { u1, u2 } = recordIndexColumns(types[name]!, stored(name, data));
          for (const [slot, value] of [u1, u2].entries()) {
            if (!value) continue;
            if (taken.has(`${slot}:${value}`)) refuse("object_unique_violation", `Another record already has this ${[types[name]!.unique[slot]!].flat().join(" + ")}.`);
            taken.add(`${slot}:${value}`);
          }
        }
      }
      for (const [name, store] of staged) records.set(name, store);
      metadata.clear();
      for (const [key, value] of stagedMetadata) metadata.set(key, value);
      return touched.map(({ name, id, written, existed }) => {
        const key = revisionKey(name, id);
        if (!written) {
          if (!records.get(name)!.has(id)) revisions.delete(key);
          return null;
        }
        const revision = (existed ? revisions.get(key) ?? 1 : 0) + 1;
        revisions.set(key, revision);
        return revision;
      });
    },
    objectsQuery: async (name, query) => {
      const { where: requested = {}, orderBy, limit = 50, cursor } = (query ?? {}) as { where?: Record<string, unknown>; orderBy?: { field: string; direction?: string }; limit?: number; cursor?: string | null };
      object(name);
      const plan = planQuery(types[name]!, storedWhere(types[name]!, requested, codec), orderBy);
      const all = found(name, plan, orderBy?.direction);
      const from = cursor ? decodeCursor(plan, orderBy?.direction, cursor) : null;
      const sign = orderBy?.direction === "desc" ? -1 : 1;
      const rest = from ? all.filter(({ id, sort }) => sign * (byText(sort, from.sort) || byText(id, from.id)) > 0) : all;
      const page = rest.slice(0, Math.min(Math.max(1, limit), 100));
      return copy({
        records: page.map(({ id, data }) => ({ id, data: data, revision: revisions.get(revisionKey(name, id)) ?? 1, ...(metadata.get(revisionKey(name, id)) ?? { handle: null, status: defaultStatus(name) }) })),
        nextCursor: page.length < rest.length ? encodeCursor(plan, orderBy?.direction, page.at(-1)!) : null,
      });
    },
    objectsCount: async (name, where) => {
      object(name);
      return found(name, planQuery(types[name]!, storedWhere(types[name]!, where ?? {}, codec))).length;
    },
    objectsTotals: async (name, total, query) => {
      object(name);
      const declaration = types[name]!;
      const { where = {}, groupBy } = (query ?? {}) as { where?: unknown; groupBy?: unknown };
      const plan = planTotals(declaration, total, storedWhere(declaration, where, codec), groupBy);
      // The platform keeps these rows with every write; here each record is added up on the call.
      const rows = new Map<string, { by: StoredTotal["by"]; n: number; s: bigint[] }>();
      for (const data of object(name).values()) {
        const added = recordTotals(declaration, stored(name, data))?.find((entry) => entry.t === plan.id);
        if (!added || (plan.range && !(added.k >= plan.range.gte && added.k < plan.range.lt))) continue;
        const row = rows.get(added.k) ?? { by: added.by, n: 0, s: [0n, 0n, 0n, 0n] };
        rows.set(added.k, { by: row.by, n: row.n + 1, s: [added.s1, added.s2, added.s3, added.s4].map((amount, index) => BigInt(amount) + row.s[index]!) });
      }
      return copy({ rows: addTotals(declaration, plan, [...rows.values()].map(({ by, n, s }) => ({ by, n, s: s.map(String) })), codec) });
    },
    kvGet: async (key) => {
      const revision = kvLive(requireKvKey(key));
      return revision === null ? null : copy({ value: kv.get(key), revision });
    },
    kvSet: async (key, value, options) => {
      const expected = options?.expectedRevision === undefined ? undefined : requireKvRevision(options.expectedRevision);
      requireKvKey(key);
      const stored = JSON.parse(requireKvValue(value, options?.secret === true)) as unknown;
      const ttl = requireKvTtl(options?.ttlSeconds);
      const current = kvLive(key);
      if (expected !== undefined && current !== expected) {
        refuse("kv_conflict", `${key} changed since it was read: read it again and retry.`);
      }
      const revision = (current ?? 0) + 1;
      kv.set(key, stored);
      kvRevisions.set(key, revision);
      if (ttl === null) kvExpiry.delete(key);
      else kvExpiry.set(key, Math.floor(clock() / 1000) + ttl);
      return { revision };
    },
    kvDelete: async (key) => {
      dropKv(requireKvKey(key));
    },
    kvList: async (prefix = "") => {
      const wanted = requireKvPrefix(prefix);
      return [...kv.keys()].filter((key) => key.startsWith(wanted) && kvLive(key) !== null).sort().slice(0, PLUGIN_KV_LIST_LIMIT);
    },
    httpFetch: async (url, init) => {
      let host = "";
      try {
        const parsedUrl = new URL(url);
        if (parsedUrl.protocol !== "https:") refuse("http_not_allowed", "The URL must start with https://.");
        host = parsedUrl.hostname;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("[")) throw error;
        refuse("http_not_allowed", "Enter a full URL.");
      }
      const refusal = hostRefusal(url);
      if (refusal) refuse("http_not_allowed", refusal);
      if (!options.fetch) refuse("http_failed", `The request to ${host} failed.`);
      const response = await options.fetch(url, copy(init));
      return { status: response.status, headers: response.headers ?? {}, body: response.body };
    },
    customFieldsGet: async (ownerType, ownerId) => {
      if (!manifest.customFields.some((field) => field.ownerType === ownerType)) refuse("custom_fields_undeclared", `The plugin declares no ${ownerType} custom fields.`);
      return copy(customFields.get(`${ownerType}:${ownerId}`) ?? {});
    },
    customFieldsSet: async (ownerType, ownerId, values) => {
      const declared = new Set(manifest.customFields.filter((field) => field.ownerType === ownerType).map((field) => field.key));
      const undeclared = Object.keys(values).find((key) => !declared.has(key));
      if (undeclared) refuse("custom_fields_undeclared", `Custom field ${ownerType}.${undeclared} is not declared in the manifest.`);
      // The platform's codec: a value it would refuse is refused here (money takes { amountMinor, currency } only, on the
      // step a new store in the currency prices in: whole taka).
      const next: Record<string, unknown> = { ...customFields.get(`${ownerType}:${ownerId}`) };
      for (const [key, value] of Object.entries(values)) {
        const field = manifest.customFields.find((entry) => entry.ownerType === ownerType && entry.key === key)!;
        const type = field.type as CustomFieldType;
        const written = { ...codec, priceIncrementMinor: defaultPriceIncrementMinor(codec.currencyCode) };
        const validations = parseCustomFieldValidations(type, field.to ? { to: field.to } : {}, codec);
        if (!validations.ok) refuse("custom_fields_invalid", `${ownerType}.${key}: ${validations.issue.message}`);
        const parsed = parseCustomFieldValue({ type, validations: validations.value }, value, written);
        if (!parsed.ok) refuse("custom_fields_invalid", `${ownerType}.${key}: ${parsed.issue.message}`);
        // Kept in the wire form a read returns (money as { amountMinor, currency }).
        if (parsed.value === null) delete next[key];
        else next[key] = customFieldWireValue(type, parsed.value, codec);
      }
      customFields.set(`${ownerType}:${ownerId}`, next);
    },
    // An idempotency key sends once in 24 hours, a marketing message's in 90 days.
    messagingEmail: async (input) => sendMessage("email", input, sent.emails),
    messagingSms: async (input) => sendMessage("sms", input, sent.sms),
    messagingChat: async (input) => sendMessage("chat", input, sent.chats),
    messagingNotifyStaff: async (input) => void sent.notices.push(copy(input)),
    messagingPush: async (input) => {
      checkPerson(input, "push");
      checkTexts(input, "push");
      if (neverOrdered(input)) return { delivered: false };
      sent.pushes.push(copy(input));
      return { delivered: true };
    },
    timelineAdd: async (input) => {
      const entry = copy(input) as { kind?: unknown };
      if (!pluginScopePermissions(manifest.scopes).has("orders.edit")) refuse("timeline_not_allowed", "Writing to order timelines needs the write_orders scope.");
      if (!manifest.admin.timeline.some((declared) => declared.kind === entry.kind)) refuse("timeline_undeclared", `Timeline kind ${String(entry.kind)} is not declared in the manifest.`);
      sent.timeline.push(entry);
      return { id: `oev_test${sent.timeline.length}` };
    },
    // The host's checks (apps/api/src/plugins/bridge.ts); one hold and one assessment per order.
    ordersHold: async (input) => {
      const hold = copy(input) as { orderId?: unknown; reason?: unknown };
      if (!permissions.has("orders.edit")) refuse("orders_not_allowed", "Holding orders needs the write_orders scope.");
      if (typeof hold.orderId !== "string" || hold.orderId.length < 1 || hold.orderId.length > 128) refuse("orders_invalid", "orderId is an order id.");
      if (typeof hold.reason !== "string" || !hold.reason.trim() || hold.reason.length > 500) refuse("orders_invalid", "reason is text of 1 to 500 characters.");
      if (!sent.holds.some((entry) => (entry as { orderId: string }).orderId === hold.orderId)) sent.holds.push(hold);
    },
    // Only the app's own hold; the first release advances the revision, a repeat changes nothing.
    ordersRelease: async (input) => {
      const release = copy(input) as { orderId?: unknown; expectedRevision?: unknown };
      if (!permissions.has("orders.change_status")) refuse("orders_not_allowed", "Releasing holds needs the write_orders scope.");
      if (typeof release.orderId !== "string" || release.orderId.length < 1 || release.orderId.length > 128) refuse("orders_invalid", "orderId is an order id.");
      if (typeof release.expectedRevision !== "number" || !Number.isSafeInteger(release.expectedRevision) || release.expectedRevision < 1) {
        refuse("orders_invalid", "expectedRevision is the order revision you read.");
      }
      if (!sent.holds.some((entry) => (entry as { orderId: string }).orderId === release.orderId)) refuse("orders_hold_not_found", "This app placed no hold on the order.");
      const earlier = sent.releases.find((entry) => (entry as { orderId: string }).orderId === release.orderId) as { revision: number } | undefined;
      if (earlier) return { revision: earlier.revision, replayed: true };
      const revision = release.expectedRevision + 1;
      sent.releases.push({ orderId: release.orderId, revision });
      return { revision, replayed: false };
    },
    ordersAssessRisk: async (input) => {
      const risk = copy(input) as { orderId?: unknown; level?: unknown; reasons?: unknown };
      if (!permissions.has("orders.edit")) refuse("orders_not_allowed", "Assessing orders needs the write_orders scope.");
      if (typeof risk.orderId !== "string" || risk.orderId.length < 1 || risk.orderId.length > 128) refuse("orders_invalid", "orderId is an order id.");
      if (risk.level !== "low" && risk.level !== "medium" && risk.level !== "high") refuse("orders_invalid", "level is low, medium or high.");
      if (!Array.isArray(risk.reasons) || risk.reasons.length > 5 || !risk.reasons.every((reason) => typeof reason === "string" && reason.trim() && reason.length <= 200)) {
        refuse("orders_invalid", "reasons are up to five texts of 1 to 200 characters.");
      }
      if (!sent.risks.some((entry) => (entry as { orderId: string }).orderId === risk.orderId)) sent.risks.push(risk);
    },
    ordersRiskHistory: async (orderId) => {
      if (!permissions.has("orders.view")) refuse("orders_not_allowed", "Reading order history needs the read_orders scope.");
      if (typeof orderId !== "string" || orderId.length < 1 || orderId.length > 128) refuse("orders_invalid", "orderId is an order id.");
      return copy({ delivered: 0, open: 0, ...(options.riskHistory?.(orderId) ?? { orders: 0, cancelled: 0, returnedToSender: 0 }) });
    },
    // The host's checks (apps/api/src/plugins/customer-roles.ts): read_customers, a live customer, at most 10 roles per customer.
    customerRolesGrant: async (customerIdInput, roleInput, refInput) => {
      requireCustomers();
      const customerId = customerIdOf(customerIdInput);
      const role = roleOf(roleInput);
      if (refInput !== undefined && refInput !== null && (typeof refInput !== "string" || !PLUGIN_CUSTOMER_ROLE_REF_PATTERN.test(refInput))) {
        refuse("customers_invalid", "ref is 1 to 128 printable characters.");
      }
      if (liveCustomers && !liveCustomers.has(customerId)) refuse("customers_not_found", "The customer was not found.");
      const held = roles.get(customerId) ?? new Map<string, { ref: string | null; grantedAt: string }>();
      if (!held.has(role) && held.size >= PLUGIN_CUSTOMER_ROLES_MAX) {
        refuse("customer_roles_limit", `An app gives one customer at most ${PLUGIN_CUSTOMER_ROLES_MAX} roles; revoke one first.`);
      }
      held.set(role, { ref: (refInput as string | null | undefined) ?? null, grantedAt: held.get(role)?.grantedAt ?? new Date().toISOString() });
      roles.set(customerId, held);
    },
    customerRolesRevoke: async (customerIdInput, roleInput) => {
      requireCustomers();
      const customerId = customerIdOf(customerIdInput);
      roles.get(customerId)?.delete(roleOf(roleInput));
    },
    customerRolesList: async (customerIdInput): Promise<PluginCustomerRoleGrant[]> => {
      requireCustomers();
      const customerId = customerIdOf(customerIdInput);
      const held = roles.get(customerId) ?? new Map<string, { ref: string | null; grantedAt: string }>();
      return rolesOf(customerId).map((entry) => ({ ...entry, grantedAt: held.get(entry.role)!.grantedAt }));
    },
    // The host's checks (apps/api/src/plugins/jobs.ts): a declared job, 16 KiB of input, an idempotent key, a time at most 60 days ahead, the jobs an app may have running or waiting.
    jobsStart: async (nameInput, optionsInput) => {
      if (typeof nameInput !== "string" || !manifest.jobs.some((job) => job.name === nameInput)) {
        refuse("jobs_undeclared", `Job ${String(nameInput).slice(0, 48)} is not declared in the manifest.`);
      }
      const startOptions = (optionsInput ?? {}) as { input?: unknown; key?: unknown; at?: unknown };
      if (typeof startOptions !== "object" || Array.isArray(startOptions)) refuse("jobs_invalid", "options is { input?, key?, at? }.");
      const input = startOptions.input === undefined ? null : startOptions.input;
      const bytes = pluginJsonBytes(input);
      if (bytes === null) refuse("jobs_invalid", "input must be JSON.");
      if (bytes > PLUGIN_JOB_INPUT_MAX_BYTES) refuse("jobs_invalid", `input is at most ${PLUGIN_JOB_INPUT_MAX_BYTES / 1024} KiB of JSON.`);
      const key = startOptions.key;
      if (key !== undefined && (typeof key !== "string" || !PLUGIN_JOB_KEY_PATTERN.test(key))) refuse("jobs_invalid", "key is 8 to 200 printable characters.");
      const time = startOptions.at === undefined ? null : checkPluginJobTime(startOptions.at, clock());
      if (time && !time.ok) refuse("jobs_invalid", time.message);
      const dueAt = time ? time.seconds : null;
      if (typeof key === "string") {
        const earlier = [...jobs.values()].find((job) => job.name === nameInput && job.key === key);
        if (earlier) {
          if (JSON.stringify(earlier.input) !== JSON.stringify(input)) refuse("jobs_key_reused", "This key started the job with a different input.");
          return { id: earlier.id, status: jobView(earlier).status };
        }
      }
      const open = [...jobs.values()].filter((job) => job.status === "running");
      if (dueAt === null && open.filter((job) => !jobWaits(job)).length >= caps.runningJobs) refuse("jobs_limit", `An app runs at most ${caps.runningJobs} jobs at once; wait for one to finish.`);
      if (open.length >= caps.waitingJobs) refuse("jobs_limit", `An app may have at most ${caps.waitingJobs} jobs that have not ended, waiting ones (at) included; cancel one, or let one end first.`);
      jobSerial += 1;
      const now = new Date().toISOString();
      const id = `job_${jobSerial.toString(16).padStart(32, "0")}`;
      jobs.set(id, {
        id, name: nameInput, input: copy(input), state: null, status: "running", done: 0, total: 0, message: null, error: null,
        steps: 0, attempts: 0, dueAt, key: typeof key === "string" ? key : null, createdAt: now, updatedAt: now, finishedAt: null,
      });
      return { id, status: dueAt === null ? "running" : "waiting" };
    },
    jobsGet: async (id) => {
      const job = typeof id === "string" && PLUGIN_JOB_ID_PATTERN.test(id) ? jobs.get(id) : undefined;
      return job ? jobView(job) : null;
    },
    jobsList: async (optionsInput) => {
      const listOptions = (optionsInput ?? {}) as { name?: unknown; limit?: unknown };
      const limit = listOptions.limit ?? PLUGIN_JOB_LIST_MAX;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PLUGIN_JOB_LIST_MAX) refuse("jobs_invalid", `limit is 1 to ${PLUGIN_JOB_LIST_MAX}.`);
      return [...jobs.values()].filter((job) => listOptions.name === undefined || job.name === listOptions.name)
        .reverse().slice(0, limit).map(jobView);
    },
    jobsCancel: async (which) => {
      if (typeof which === "object" && which !== null) {
        const { name, key } = which as { name?: unknown; key?: unknown };
        if (typeof name !== "string" || typeof key !== "string" || !PLUGIN_JOB_KEY_PATTERN.test(key)) refuse("jobs_invalid", "Cancel a job by its id, or by { name, key }.");
        const keyed = [...jobs.values()].find((entry) => entry.name === name && entry.key === key);
        if (keyed?.status === "running") finishJob(keyed, "failed", "cancelled");
        return keyed ? jobView(keyed) : null;
      }
      const job = typeof which === "string" ? jobs.get(which) : undefined;
      if (!job) refuse("jobs_not_found", "The job was not found.");
      if (job.status === "running") finishJob(job, "failed", "cancelled");
      return jobView(job);
    },
    // The host's checks (packages/core/src/modules/app-files): the app's own live file, bounded slices of whole lines.
    filesCreate: async (input) => {
      const checked = checkPluginFile(input);
      if (!checked.ok) refuse("files_invalid", checked.message);
      const { file } = checked;
      let bytes = file.bytes;
      if (file.from) {
        const answer = await bridge.httpFetch(file.from.url, file.from.init) as { status: number; body: string };
        if (answer.status < 200 || answer.status > 299) refuse("http_failed", `The address answered ${answer.status}, not a file.`);
        bytes = new TextEncoder().encode(answer.body);
        const problem = bytes.byteLength === 0 ? "The file is empty." : pluginFileTypeProblem(file.mediaType, bytes);
        if (problem) refuse("files_invalid", problem);
      }
      withinFileSize(bytes!.byteLength);
      return addFile("fil", { bytes: bytes!.slice(), name: file.name, mediaType: file.mediaType, route: null, ttlSeconds: file.ttlSeconds });
    },
    filesAppend: async (id, data) => {
      const read = pluginFileBytes(data);
      if (!read.ok) refuse("files_invalid", read.message);
      const file = requireFile(id);
      if (file.route !== null) refuse("files_invalid", "A file somebody gave is theirs as they gave it: make a new one with ctx.files.create.");
      const again = fileStep !== null && file.written?.step === fileStep.step ? file.written : null;
      const kept = again && again.run !== fileStep!.run ? file.bytes.subarray(0, again.before) : file.bytes;
      const bytes = new Uint8Array(kept.byteLength + read.bytes.byteLength);
      withinFileSize(bytes.byteLength);
      bytes.set(kept);
      bytes.set(read.bytes, kept.byteLength);
      file.bytes = bytes;
      if (fileStep) file.written = { ...fileStep, before: again?.before ?? kept.byteLength };
      else delete file.written;
      return fileView(file);
    },
    filesGet: async (id) => {
      const file = liveFile(id);
      return file ? fileView(file) : null;
    },
    filesRead: async (id, optionsInput) => {
      const bounds = pluginUploadReadBounds(optionsInput);
      if (!bounds.ok) refuse("files_invalid", bounds.message);
      const { bytes, mediaType } = requireFile(id);
      if (!isTextFile(mediaType)) refuse("files_invalid", `read answers text, and this is ${mediaType}: hand it out by its id (ui.to.file, a route's { file }).`);
      const sizeBytes = bytes.byteLength;
      if (bounds.offset > sizeBytes) refuse("files_invalid", `offset is at most the file's ${sizeBytes} bytes.`);
      const slice = pluginUploadSlice(bytes.slice(bounds.offset, bounds.offset + bounds.length), bounds.offset, sizeBytes);
      if (!slice) refuse("files_invalid", "offset falls inside a character: pass 0 or the nextOffset a read answered.");
      return slice;
    },
    filesDelete: async (id) => {
      const file = liveFile(id);
      if (file) files.delete(file.id);
      return file !== null;
    },
  };

  const seed: PluginContextSeed = {
    plugin: { id: manifest.id, version: manifest.version },
    store: { name: "Test store", url: "https://shop.test", currency: "BDT", decimalPlaces: 2, timezone: "Asia/Dhaka", locale: "en", ...options.store },
    settings: { ...pluginSettingDefaults(manifest.settings), ...options.settings },
    objects: [...Object.keys(manifest.objects), ...(manifest.readAppObjects ?? [])],
    inventory: pluginHandlerInventory(manifest, declared),
    features: declared.features.map((feature) => feature.id).filter((id) => features.includes(id)),
  };

  // The stored settings as the platform keeps them: the merchant's translations beside the values.
  const storedSettings = { ...seed.settings, [PLUGIN_SETTING_TRANSLATIONS_KEY]: options.settingTranslations ?? {} };
  const defaultLanguage = options.defaultLanguage ?? "en";
  const run = async (
    invocation: Parameters<typeof invokePluginDefinition>[1],
    runBridge: PluginRuntimeBridge = bridge,
  ): Promise<PluginInvocationResult> => {
    // A function hears its translatable settings in the buyer's language, as the host sends them.
    const language = invocation.kind === "function" ? (invocation.input as { language?: unknown }).language : undefined;
    const runSeed = typeof language === "string"
      ? { ...seed, settings: localizePluginSettingValues(manifest.settings, seed.settings, storedSettings, { locale: language, defaultLocale: defaultLanguage }) }
      : seed;
    const result = await invokePluginDefinition(module, copy(invocation), copy(runSeed), invocation.kind === "function" ? null : metered(runBridge));
    logs.push(...result.logs);
    // As the platform writes it: the wrapper sends a refusal's words and values apart.
    if (result.error?.text) result.error.message = appTextIn(result.error.text);
    return copy(result);
  };

  /** A function input's signed-in buyer gets the roles the app granted, as the platform fills them per app. */
  // As the host sends it: the cart's customer carries this app's roles, and
  // `cart.attributes` only this app's own answers (`<app id>.<key>`).
  /** Where a single-key read's record is (`object`, `id`) and the revision checkout read, for a commit. */
  type CommitTarget = { object: string; id: string | null; revision: number | null; typedCode?: true };
  /** Results of `fn` whose answer may commit holds, with the records their reads named. */
  const commitTargets = new WeakMap<object, { point: PluginFunctionPoint; targets: Record<string, CommitTarget> }>();
  /** The reads a test passes itself; none, or `{}` as a fixture has it, means the harness's own records are read. */
  const givenReads = (input: unknown): FunctionReads | undefined => {
    const given = (input as { reads?: FunctionReads }).reads;
    return given && Object.keys(given).length > 0 ? given : undefined;
  };
  /**
   * The function's declared reads as the host resolves them
   * (packages/core/src/modules/checkout/app-reads.ts), from the harness's own
   * records and custom fields: keyed by the buyer, the order shown, the
   * cart's SKUs or products, the app's checkout attributes, or one hop. `given` are
   * reads the test passed itself; the targets then take their revisions.
   */
  const resolveReads = (declarations: readonly FunctionReadDeclaration[], input: unknown, given: FunctionReads | undefined) => {
    type Sku = { variantId: string; productId: string };
    type Line = Sku & { properties?: Record<string, string>; bundle?: { parent?: Sku | null } | null };
    const value = input as { cart?: { customer?: { id?: string } | null; lines?: Line[]; attributes?: Record<string, string>; discountCodes?: string[] } | null; order?: { orderId?: string; lines?: Line[] } | null; customer?: { id?: string } | null; attributes?: Record<string, string> };
    const customerId = value.cart?.customer?.id ?? value.customer?.id ?? null;
    // A bundle's own SKU and product (`bundle.parent`) are read beside its lines', as the host reads them.
    const lines = (value.cart?.lines ?? value.order?.lines ?? []).flatMap((line) => [line, ...(line.bundle?.parent ? [line.bundle.parent] : [])]);
    // A checkout attribute's answer: `cart.attributes` by `<app id>.<key>`, a Buyer UI input's own `attributes` by bare key.
    const attribute = (key: string) => value.cart?.attributes?.[`${manifest.id}.${key}`] ?? value.attributes?.[key];
    const now = (input as { now?: string }).now ?? functionClock(clock());
    // The host's own rule for what a key names here: nothing for a guest, nothing before an answer.
    const facts = { customerId, orderId: value.order?.orderId ?? null, attribute };
    const reads: FunctionReads = {};
    const targets: Record<string, CommitTarget> = {};
    const recordOf = (object: string, id: string): FunctionReadRecord | null => {
      const data = records.get(object)?.get(id);
      return data ? copy({ revision: revisions.get(revisionKey(object, id)) ?? 1, data }) : null;
    };
    const unique = (ids: string[]) => [...new Set(ids)];
    for (const read of declarations) {
      const key = functionReadKey(read);
      const ids = key === "line.variantId" ? unique(lines.map((line) => line.variantId))
        : key === "line.productId" ? unique(lines.map((line) => line.productId))
          : key === "discountCode" ? unique((value.cart?.discountCodes ?? []).map(normalizeDiscountCode)).filter((code) => recordId(code) !== null)
            : lineInputOfKey(key) !== null ? lineInputAnswers(value.cart?.lines ?? [])[`${manifest.id}.${lineInputOfKey(key)}`] ?? []
            : key && (typeof key === "string" || "join" in key) ? [recordKeyId(key, facts)].filter((id): id is string => id !== null) : [];
      if (isListRead(read)) {
        // A list read, as the host reads it: one declared index, equality on its leading fields, from the run's clock.
        const list = resolveListRead(read.list, facts);
        if (!list) {
          reads[read.as] = [];
          continue;
        }
        reads[read.as] = found(read.object, planList(types[read.object]!, list, now), list.direction)
          .slice(0, list.limit)
          .map(({ id, data }) => copy({ id, revision: revisions.get(revisionKey(read.object, id)) ?? 1, data }));
        continue;
      }
      if (isCustomFieldsRead(read)) {
        const fields = customFieldsReadFields(read);
        const pick = (ownerId: string): FunctionReadRecord | null => {
          const all = customFields.get(`${fields[0]!.ownerType}:${ownerId}`) ?? {};
          const data = Object.fromEntries(fields.filter((field) => field.key in all).map((field) => [field.key, all[field.key]]));
          return Object.keys(data).length > 0 ? { revision: 0, data: copy(data) } : null;
        };
        reads[read.as] = isKeyedRead(read)
          ? Object.fromEntries(ids.flatMap((id) => { const record = pick(id); return record ? [[id, record]] : []; }))
          : ids[0] ? pick(ids[0]) : null;
        continue;
      }
      const hop = functionReadHop(read.key);
      if (hop) {
        const source = given?.[hop.as] ?? reads[hop.as];
        const id = source && "data" in source ? recordId((source as FunctionReadRecord).data[hop.field]) : null;
        reads[read.as] = id ? recordOf(read.object, id) : null;
        if (id) targets[read.as] = { object: read.object, id, revision: null };
      } else if (isKeyedRead(read)) {
        reads[read.as] = Object.fromEntries(ids.flatMap((id) => { const record = recordOf(read.object, id); return record ? [[id, record]] : []; }));
        for (const id of ids) targets[`${read.as}\u0000${id}`] = { object: read.object, id, revision: null, ...(functionReadKey(read) === "discountCode" ? { typedCode: true as const } : {}) };
      } else {
        reads[read.as] = ids[0] ? recordOf(read.object, ids[0]) : null;
        // A record of the order itself (`key: "order"`): created with it, under the id `harness.commit` gives it.
        if (ids[0] || (read.key === "order" && !facts.orderId)) targets[read.as] = { object: read.object, id: ids[0] ?? null, revision: null };
      }
    }
    const used = given ?? reads;
    for (const [name, target] of Object.entries(targets)) {
      const [as, key] = name.split("\u0000") as [string, string?];
      const record = (key === undefined ? used[as] : (used[as] as Record<string, FunctionReadRecord> | undefined)?.[key]) as FunctionReadRecord | null | undefined;
      target.revision = record && typeof record.revision === "number" ? record.revision : null;
    }
    return { reads, targets };
  };

  const withRoles = <T,>(input: T): T => {
    const cart = (input as { cart?: { customer?: { id?: unknown; roles?: unknown } | null; attributes?: unknown } | null } | null)?.cart;
    if (!cart) return input;
    const prefix = `${manifest.id}.`;
    const attributes = cart.attributes && typeof cart.attributes === "object"
      ? Object.fromEntries(Object.entries(cart.attributes as Record<string, unknown>).filter(([key]) => key.startsWith(prefix)))
      : cart.attributes;
    const customer = cart.customer && cart.customer.roles === undefined && typeof cart.customer.id === "string"
      ? { ...cart.customer, roles: rolesOf(cart.customer.id) }
      : cart.customer;
    return { ...input, cart: { ...cart, ...(attributes !== undefined ? { attributes } : {}), ...(customer !== undefined ? { customer } : {}) } } as T;
  };

  const stoppedByLimit = (result: PluginInvocationResult | undefined) => result?.error?.code === "rate_limited" && !result.error.uncertain;

  /** Runs one step of a running job, as the platform's drain does (attempts, validation, done). */
  const stepJob = async (id: string): Promise<PluginJobTestStep> => {
    const job = jobs.get(id);
    if (!job) throw new Error(`No job ${id}.`);
    if (job.status !== "running") throw new Error(`Job ${id} is ${job.status}.`);
    if (!jobIsDue(job)) throw new Error(`Job ${id} waits until ${jobDueIso(job)}: move the harness's \`clock\` there first.`);
    fileStep = { step: `${id}:${job.steps + 1}`, run: (fileRuns += 1) };
    let result = await run({ kind: "job", name: job.name, job: { id, name: job.name, input: copy(job.input), state: copy(job.state), step: job.steps + 1, dueAt: jobDueIso(job) } });
    fileStep = null;
    // Cancelled during the step: nothing commits.
    if (job.status !== "running") return { result, job: jobView(job) };
    // Stopped by a minute's limit before it sent anything: the same step later, no attempt spent.
    if (stoppedByLimit(result)) return { result, job: jobView(job) };
    const checked = result.ok ? checkPluginJobStep(result.value, clock()) : null;
    if (!checked || !checked.ok) {
      const code: PluginJobErrorCode = checked ? "job_invalid_step" : "job_step_failed";
      if (checked && !checked.ok) result = { ...result, ok: false, value: null, error: { code, message: checked.message } };
      job.attempts += 1;
      job.updatedAt = new Date().toISOString();
      if (job.attempts >= PLUGIN_JOB_STEP_ATTEMPTS) finishJob(job, "failed", code);
      return { result, job: jobView(job) };
    }
    const step = checked.value;
    job.steps += 1;
    job.attempts = 0;
    job.dueAt = step.at;
    if (!step.state.keep) job.state = step.state.value;
    if (step.progress) {
      job.done = step.progress.done;
      job.total = step.progress.total;
    }
    if (step.message !== null) job.message = step.message;
    job.updatedAt = new Date().toISOString();
    if (step.done) finishJob(job, "done", null);
    return { result, job: jobView(job) };
  };

  const harness = {
    /**
     * The hosts the store owner agreed to (`merchantHosts`): `submitForm` adds
     * those of the form's host fields, as if they said yes. Delete one to test
     * the day they take it away.
     */
    merchantHosts,
    manifest,
    records,
    kv,
    customFields,
    logs,
    sent,
    /** Delivers an event; pass the same `id` again to test that a redelivery changes nothing. */
    event: <T extends EventTopic>(
      topic: T,
      resource: { type: string; id: string },
      // A test names only the facts it reads; each one it names is type-checked.
      facts: Partial<EventFacts<T>> & Record<string, unknown> = {},
      options: { id?: string; occurredAt?: string } = {},
    ) => run({
      kind: "event",
      event: {
        id: options.id ?? `evt_test_${Date.now()}${Math.random().toString(16).slice(2, 8)}`,
        topic,
        apiVersion: "2026-10",
        occurredAt: options.occurredAt ?? new Date().toISOString(),
        resource,
        facts: facts as PluginEvent<T>["facts"],
      },
    }),
    /**
     * Ends an online checkout before its order was placed (never paid): the `order.expired` the store sends,
     * for an app that gives back what its function committed with the order.
     */
    expireOrder: (orderId: string) => run({
      kind: "event",
      event: fixtures.event("order.expired", { resource: { type: "order", id: orderId }, facts: { orderId } }),
    }),
    /** Delivers a whole event (build one with `fixtures.event`). */
    deliver: (event: PluginEvent) => run({ kind: "event", event }),
    /**
     * The app's line inputs (`checkout.lineInputs`) as a buyer reading
     * `language` sees them (default: the harness's): the manifest's words
     * through its translations, the merchant's where an input names a setting
     * (with `textRevision`), exactly as the product page and checkout resolve
     * them. A line's answer sends the input's `textRevision` back as its
     * `revision`; a function sees both in `line.inputRevisions`.
     */
    lineInputs: (language: string = options.language ?? "en"): AppLineInputDeclaration[] =>
      appLineInputsInLanguage(
        manifest.checkout?.lineInputs ?? [],
        { settings: manifest.settings, storedSettings },
        pluginTextChain(manifest.translations, { locale: language, defaultLocale: defaultLanguage }),
        { locale: language, defaultLocale: defaultLanguage },
      ),
    /**
     * Runs one function the way checkout does: the input is parsed with the
     * point's schema (a mismatch throws: on the platform it is the host's
     * own input), and the answer is checked like the host checks it. An
     * invalid answer comes back as `ok: false` with `function_invalid_output`
     * (production skips the app, or stops checkout with `onError: "block"`).
     * Pass `reads` as the host resolves the function's declared reads.
     */
    fn: async <P extends PluginFunctionPoint>(point: P, input: PluginFunctionInputDraft<P>): Promise<PluginFunctionTestResult<P>> => {
      const declaration = manifest.functions.find((fn) => fn.point === point);
      if (!declaration) throw new Error(`The manifest declares no ${point} function.`);
      // Never a silent null: on the platform a function without `uses` reads none, whatever the buyer chose.
      if ((input as { cart?: { paymentMethod?: unknown } }).cart?.paymentMethod && !functionUsesPaymentMethod(manifest, point)) {
        throw new Error(`The ${point} function is not given cart.paymentMethod: declare { point: "${point}", uses: ["paymentMethod"] } in the manifest to get it.`);
      }
      const scoped = withRoles(input);
      const given = givenReads(input);
      const timed = { now: functionClock(clock()), language: options.language ?? "en", ...scoped };
      const { reads, targets } = resolveReads(declaration.reads ?? [], timed, given);
      const checked = PLUGIN_FUNCTION_SCHEMAS[point].input.safeParse(given === undefined ? { ...timed, reads } : timed);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        throw new TypeError(`Invalid ${point} input at ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"}.`);
      }
      const result = await run({ kind: "function", point, input: checked.data });
      const answer = result.ok ? checkPluginFunctionOutput(point, result.value, { language: (checked.data as { language?: string }).language ?? null }) : null;
      // A label the store draws in its own word instead is in the run's log, as production logs it.
      const notices = answer?.ok && answer.notices ? answer.notices.map((message) => ({ level: "warn" as const, message: `function:${point}: ${message}` })) : [];
      const tested: PluginFunctionTestResult<P> = !answer ? { ...result, value: null }
        : answer.ok ? { ...result, value: answer.value, logs: [...result.logs, ...notices] }
          : { ...result, ok: false, value: null, error: { code: answer.code, message: answer.message } };
      commitTargets.set(tested, { point, targets });
      return tested;
    },
    /**
     * Places the order a `cart.validate` or `checkout.discounts` answer was
     * given for: its `commit` holds are written as the platform writes them
     * with the order, each at the revision the function read, all or nothing
     * (a discount's only when it answered a discount or a claim, and a typed
     * code's record only with that code's). A record that
     * changed since, or exists where the read found none, refuses the order
     * with `app_offer_changed` and writes nothing: run the function twice on
     * the same records, commit both, and the second loses the last place.
     * A record of the order itself (`key: "order"`) is created under the
     * `orderId` you pass: use the same id in the events that follow.
     */
    commit: async (result: PluginFunctionTestResult<PluginFunctionPoint>, order: { orderId?: string } = {}): Promise<{ ok: true; written: number } | { ok: false; code: "app_offer_changed" }> => {
      const entry = commitTargets.get(result);
      if (!entry) throw new Error("harness.commit takes a result harness.fn returned.");
      const value = result.value as { commit?: Array<{ as: string; key?: string; record: Record<string, unknown> }>; discounts?: Array<{ code?: string }>; claims?: Array<{ code: string }> } | null;
      const holds = result.ok && value?.commit ? value.commit : [];
      if (holds.length === 0 || (entry.point === "checkout.discounts" && (value?.discounts?.length ?? 0) + (value?.claims?.length ?? 0) === 0)) return { ok: true, written: 0 };
      const codes = new Set([...value?.discounts ?? [], ...value?.claims ?? []].flatMap(({ code }) => (code ? [normalizeDiscountCode(code)] : [])));
      const operations = holds.map(({ as, key, record }) => {
        const name = key === undefined ? as : `${as} ${key}`;
        const target = entry.targets[key === undefined ? as : `${as}\u0000${key}`];
        if (!target) throw new Error(`commit names ${name}, which is no record this function's reads named: a read of several needs its key.`);
        const id = target.id ?? order.orderId;
        if (!id) throw new Error(`commit writes ${name}, a record of the order itself: name the order, harness.commit(result, { orderId: "order_1" }).`);
        if (entry.point === "checkout.discounts" && target.typedCode && !codes.has(id)) throw new Error(`commit writes the typed code ${id}, which no discount (\`code\`) or claim of this answer names.`);
        return { op: "put", object: target.object, id, record, expectedRevision: target.revision };
      });
      try {
        await bridge.objectsWrite(operations as never);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("[object_conflict]")) return { ok: false, code: "app_offer_changed" };
        throw error;
      }
      return { ok: true, written: operations.length };
    },
    /**
     * Renders one storefront extension the way the host does for its UI slot
     * (`input.target`): the input is parsed with the extension schema, and
     * the answer is checked like the host checks it (`{ ui }`, a buyer
     * surface document, or `{ ui: null }`). Pass `reads` as the host
     * resolves that slot's declared reads.
     */
    extension: async (input: PluginFunctionInputDraft<typeof PLUGIN_EXTENSION_RUN>): Promise<PluginFunctionTestResult<typeof PLUGIN_EXTENSION_RUN>> => {
      const target: StorefrontUiSlot = input.target;
      const declared = manifest.storefront.extensions.find((extension) => extension.target === target);
      if (!declared) throw new Error(`The manifest declares no ${target} extension.`);
      // The slot's declared reads come from the harness's records, as the host resolves them, unless the input passes its own.
      const timed = { now: functionClock(clock()), ...withRoles(input) };
      const checked = PLUGIN_EXTENSION_SCHEMAS.input.safeParse(givenReads(input) ? timed : { ...timed, reads: resolveReads(declared.reads ?? [], timed, undefined).reads });
      if (!checked.success) {
        const issue = checked.error.issues[0];
        throw new TypeError(`Invalid ${target} extension input at ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"}.`);
      }
      const result = await run({ kind: "function", point: PLUGIN_EXTENSION_RUN, input: checked.data });
      if (!result.ok) return { ...result, value: null };
      const answer = checkPluginFunctionOutput(PLUGIN_EXTENSION_RUN, result.value);
      if (answer.ok) return { ...result, value: answer.value };
      return { ...result, ok: false, value: null, error: { code: answer.code, message: answer.message } };
    },
    /** Runs one declared migration, as the platform does after an install or update; run it twice to prove it is idempotent. */
    runMigration: (version: number) => run({ kind: "migration", version }),
    /**
     * Runs every declared migration in order, like the platform on an install
     * (after an update, pass `from` to run only the ones newer than the
     * version already applied). Stops at the first failure, as the platform
     * does; `results` holds what ran.
     */
    runMigrations: async (options: { from?: number } = {}): Promise<{ ok: boolean; results: Array<{ version: number; result: PluginInvocationResult }> }> => {
      const results: Array<{ version: number; result: PluginInvocationResult }> = [];
      for (const { version } of manifest.migrations) {
        if (options.from !== undefined && version <= options.from) continue;
        const result = await run({ kind: "migration", version });
        results.push({ version, result });
        if (!result.ok) return { ok: false, results };
      }
      return { ok: true, results };
    },
    /**
     * Runs one provider operation the way the platform does: the input must
     * match the port (a mismatch throws, as it would be a platform bug), the
     * answer is validated (an invalid one fails as `provider_invalid_response`,
     * and so does a refund id that names the payment or an earlier refund)
     * and the store's messaging is refused. A `ProviderError` the operation
     * raises comes back as `error.category` / `error.uncertain`.
     */
    provider: async (providerId: string, operation: string, input: unknown): Promise<PluginInvocationResult> => {
      const declaration = manifest.providers.find((entry) => entry.id === providerId);
      if (!declaration) throw new Error(`The manifest declares no provider ${providerId}.`);
      const schemas = providerOperationSchemas(declaration.kind, operation);
      if (!schemas) throw new Error(`The ${declaration.kind} port has no ${operation} operation.`);
      const checked = schemas.input.safeParse(input);
      if (!checked.success) throw new TypeError(`Invalid ${declaration.kind}.${operation} input: ${checked.error.issues[0]?.path.join(".")} ${checked.error.issues[0]?.message}`);
      if (declaration.kind === "messaging" && operation === "send" && (checked.data as { photo?: unknown }).photo !== undefined && declaration.sendsPhotos !== true) {
        throw new Error(`The store never hands ${providerId} a photo: declare sendsPhotos: true on the provider when its channels take one.`);
      }
      const notAllowed = async () => refuse("messaging_not_allowed", "Provider operations reach their provider with ctx.http, not the store's messaging.");
      const result = await run(
        { kind: "provider", provider: providerId, operation, input: checked.data },
        { ...bridge, messagingEmail: notAllowed, messagingSms: notAllowed, messagingChat: notAllowed, messagingNotifyStaff: notAllowed, messagingPush: notAllowed },
      );
      if (!result.ok) return result;
      const answer = schemas.output.safeParse(result.value);
      const issue = answer.success
        ? declaration.kind === "payment" ? repeatedRefundId(providerId, operation, checked.data as RefundQuestion, answer.data as RefundAnswer)
          : operation === "locateMedia" ? unreachable((answer.data as { url: string }).url) : null
        : { path: answer.error.issues[0]?.path.join("."), message: answer.error.issues[0]?.message };
      if (answer.success && !issue) return { ...result, value: answer.data };
      return {
        ...result,
        ok: false,
        value: null,
        error: {
          code: "provider_invalid_response",
          message: `Invalid ${operation} answer at ${issue?.path || "(root)"}: ${issue?.message ?? "invalid"}.`,
          category: "retryable",
          uncertain: true,
        },
      };
    },
    /**
     * Runs one of the app's routes. A public route that `needs` a proven
     * order or a sign-in never runs without it, as in the store: pass
     * `{ order: { id } }` or `{ customer: { id } }`, or the call is refused.
     *
     * `uploads` is what the form brings a route that declares `files`: typed and
     * bounded as the store does (a file it would not keep throws, naming the
     * refusal), kept, and handed over as `request.files`. An answer of 400 or
     * more deletes them again, and a route hands a person's file to them alone.
     */
    route: async (surface: "admin" | "public" | "webhooks", name: string, request: PluginRouteTestRequest = {}, uploads?: PluginRouteTestUploads): Promise<PluginInvocationResult> => {
      const { customer, ...rest } = request;
      const { needs, files: fileFields } = (surface === "public" && manifest.routes.public.find((route) => route.name === name)) || {};
      if (needs === "order" ? !rest.order : needs === "customer" && !customer) {
        throw new Error(`The store never runs public/${name} without ${needs === "order" ? "a proven order" : "a signed-in customer"} (needs: "${needs}"): pass ${needs === "order" ? "{ order: { id: \"ord_1\" } }" : "{ customer: { id: \"cus_1\" } }"}.`);
      }
      if (uploads && !fileFields) throw new Error(`The manifest declares no files on ${surface}/${name}: a form's files never reach it.`);
      const person = { customerId: customer?.id ?? null, orderId: rest.order?.id ?? null };
      const kept = fileFields && givePageFiles(name, fileFields, person, uploads ?? {});
      const result = await run({
        kind: "route",
        surface,
        name,
        request: {
          method: "GET", subpath: "", query: {}, headers: {}, body: null, rawBody: null, staffId: null, rights: [],
          // The platform's core routes (`@scalius/shared/storefront-routes`), on public routes.
          routes: surface === "public" ? STOREFRONT_CORE_ROUTES : null,
          ...rest,
          ...(kept ? { files: kept } : {}),
          // A proxied buyer carries this app's roles, as the platform reads them with the session.
          ...(customer === undefined ? {} : { customer: customer === null ? null : { id: customer.id, roles: customer.roles ?? rolesOf(customer.id) } }),
        },
      });
      const answer = (result.value ?? {}) as Record<string, unknown>;
      if (kept && (!result.ok || Number(answer.status ?? 200) >= 400)) for (const file of Object.values(kept).flat()) files.delete(file.id);
      const handedOut = result.ok && surface !== "admin" && typeof answer.file === "string" ? files.get(answer.file)?.givenBy : null;
      const problem = !result.ok ? null
        : !mayTakeFile(handedOut, person)
          ? "The route answered a file somebody else gave: the store hands a person's file to them alone, and answers this 404."
          : pluginRouteAnswerProblem(surface, answer);
      return problem ? { ...result, ok: false, value: null, error: { code: null, message: problem } } : result;
    },
    /**
     * Customer roles the app granted (`ctx.customers.roles`), by customer id:
     * `{ role, ref }` by role. Proxied requests and function carts carry them.
     */
    roles: (customerId: string): PluginCustomerRole[] => rolesOf(customerId),
    /** The jobs the app started (`ctx.jobs.start`), oldest first. */
    jobs: (): PluginJob[] => [...jobs.values()].map(jobView),
    /**
     * Staff choose a file in one of the app's admin forms (`ui.fileField`):
     * the platform's checks, then the upload id the form sends as the field's
     * value. `route` is the admin route the form posts to (one the manifest
     * declares for POST, PUT or PATCH). The file is typed from its bytes
     * (`text/csv`: UTF-8 text without control characters or markup) and held
     * to the store's upload size; anything else throws, naming the upload
     * route's refusal (`upload_type_not_accepted: …`, `upload_too_large: …`).
     */
    upload: (content: string | Uint8Array, uploadOptions: { route: string; filename?: string }): PluginFile => {
      const declared = manifest.routes.admin.find((entry) => entry.name === uploadOptions.route);
      if (!declared || !declared.methods.some((method) => method === "POST" || method === "PUT" || method === "PATCH")) {
        throw new Error(`The manifest declares no admin route ${uploadOptions.route} that takes a form.`);
      }
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content.slice();
      const maxBytes = CAPACITY_LIMITS[options.capacity ?? "small"].uploads.maxBytes;
      // The upload route's refusals reach staff in the dashboard, never the app: plain errors naming the route's code.
      if (bytes.byteLength < 1 || bytes.byteLength > maxBytes) throw new Error(`upload_too_large: files must be ${maxBytes} bytes or smaller.`);
      const mediaType = sniffAdminUploadType(bytes);
      if (!mediaType) throw new Error("upload_type_not_accepted: this file type is not accepted here. Choose a CSV file.");
      return addFile("bup", { bytes, mediaType, route: uploadOptions.route, name: buyerUploadFilename(uploadOptions.filename ?? "upload.csv", mediaType), ttlSeconds: PLUGIN_UPLOAD_LIFETIME_SECONDS });
    },
    /** The app's live files, as `ctx.files.get` answers them (one the app deleted, or past its lifetime, is gone). */
    files: (): PluginFile[] => [...files.keys()].flatMap((id) => {
      const file = liveFile(id);
      return file ? [fileView(file)] : [];
    }),
    /** The bytes of one of the app's live files, as whoever saves it gets them; null when it is gone. */
    fileBytes: (id: string): Uint8Array | null => liveFile(id)?.bytes.slice() ?? null,
    /** The limit breaches the app's runs caused (a run past its platform calls); the platform stops an app after five in an hour. */
    get breaches(): ReadonlyArray<{ kind: "subrequests"; at: number }> {
      return breaches.map((breach) => ({ ...breach }));
    },
    /** The capacity the harness enforces (`options.capacity`, default `small`). */
    capacity: options.capacity ?? "small",
    /** Runs one step of a job the app started, as the platform's drain does; a waiting job runs once `clock` reaches its `dueAt`. */
    jobStep: (id: string) => stepJob(id),
    /**
     * Starts a declared job as `ctx.jobs.start` does and runs its steps until
     * it is done, failed or waiting for a time `clock` has not reached (or
     * `maxSteps`, default 100): a failed step is
     * tried again right away, three attempts in all, as the platform tries it
     * a minute later. A step stopped by a minute's limit (`rate_limited`)
     * before it sent anything ends the call and spends no attempt: move
     * `clock` on and call `jobStep`.
     */
    runJob: async (name: string, startOptions: { input?: unknown; key?: string; at?: string; maxSteps?: number } = {}): Promise<{ job: PluginJob; steps: PluginJobTestStep[] }> => {
      const { maxSteps = 100, ...start } = startOptions;
      const { id } = await bridge.jobsStart!(name, start);
      const steps: PluginJobTestStep[] = [];
      while (jobIsDue(jobs.get(id)!) && steps.length < maxSteps && !stoppedByLimit(steps.at(-1)?.result)) steps.push(await stepJob(id));
      return { job: jobView(jobs.get(id)!), steps };
    },
    cron: (name: string, scheduledAt = new Date().toISOString()) => run({ kind: "cron", name, scheduledAt }),
    lifecycle: (hook: "install" | "activate" | "deactivate" | "uninstall", keepData = true) => run({ kind: "lifecycle", hook, keepData }),
    /** Runs the `enable` or `disable` hook for one feature, as the platform does when a person turns it on or off. */
    feature: (hook: "enable" | "disable", feature: string) => run({ kind: "lifecycle", hook, feature }),
  };
  HARNESS_CURRENCY.set(harness, codec.currencyCode);
  return harness;
}

/** A test harness (`createPluginTestHarness`). */
export type PluginTestHarness = ReturnType<typeof createPluginTestHarness>;
/** Each harness's store currency (`options.store.currency`): what a money field without its own currency sends. */
const HARNESS_CURRENCY = new WeakMap<object, string>();

/**
 * Opens one of the app's admin pages, cards or widgets as the dashboard
 * does: runs the admin route (GET by default) and checks its body as an
 * admin UI document (`parsePluginUiDocument`), throwing with the issues the
 * dashboard would show staff. `nodes(type)` finds blocks to assert on:
 * `(await adminUi(harness, "overview")).nodes("chart")`.
 */
export async function adminUi(harness: PluginTestHarness, name: string, request: PluginRouteTestRequest = {}): Promise<PluginAdminUiTestResult> {
  const run = await harness.route("admin", name, request);
  if (!run.ok) throw new Error(`Admin route ${name} failed: ${run.error?.code ?? ""} ${run.error?.message ?? ""}`.trim());
  const parsed = readUiDocument((run.value as { body?: unknown } | null)?.body, "admin");
  if (!parsed.ok) throw new Error(`Admin route ${name} answered no admin UI the dashboard can draw (${parsed.reason}): ${parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`);
  const document = parsed.document;
  const nodes = <T extends PluginUiNode["type"]>(type: T) => pluginUiNodes(document.root).filter((node): node is Extract<PluginUiNode, { type: T }> => node.type === type);
  return { ...run, document, nodes };
}

/**
 * Fills in and sends one of a document's forms as the dashboard does.
 * `answers` are staff's answers by input name, in the shape the form sends
 * them (money as `{ amountMinor, currency }`); unanswered inputs keep the
 * app's `value`. Inputs a `visibleWhen` hides are neither checked nor sent
 * (`hidden`); a shown input with a problem (`problems`: required, out of
 * range, …) sends nothing. Otherwise the form's route is called with the
 * dashboard's body (`{ ...action.body, values }`, plus `target` and `ids`
 * on a resource card: `options.resource`) and its answer read as the
 * dashboard reads it, throwing when it cannot. `options.form` picks a form by its route when the
 * document has several.
 */
export async function submitForm(
  harness: PluginTestHarness,
  document: PluginUiDocument,
  answers: Record<string, PluginUiJson> = {},
  options: { form?: string; resource?: { target: string; id: string } } = {},
): Promise<PluginFormTestResult> {
  const forms = pluginUiNodes(document.root).filter((node): node is Extract<PluginUiNode, { type: "form" }> => node.type === "form"
    && (options.form === undefined || node.action.route === options.form));
  if (forms.length !== 1) throw new Error(forms.length === 0 ? "The document has no such form." : "The document has several forms: name one with { form: <route> }.");
  const form = forms[0]!;
  const inputs = pluginUiFormInputs(form.children);
  const drafts: Record<string, PluginUiInputDraft> = {};
  for (const [name, answer] of Object.entries(answers)) {
    if (!inputs.some((entry) => entry.input.name === name)) throw new Error(`The form has no input named ${name}.`);
    drafts[name] = answer !== null && typeof answer === "object" && !Array.isArray(answer) && typeof answer.amountMinor === "number"
      ? answer.amountMinor
      : answer as PluginUiInputDraft;
  }
  const submission = pluginUiFormSubmission(inputs, drafts, HARNESS_CURRENCY.get(harness) ?? "BDT");
  if (Object.keys(submission.problems).length > 0) return { ...submission, sent: null, run: null, result: {} };
  for (const host of pluginUiSubmissionHosts(inputs, submission)) harness.merchantHosts.add(host);
  return { ...submission, ...await sendAction(harness, form.action, { values: submission.values }, options.resource) };
}

/**
 * Presses one of a document's buttons as the dashboard does: the button with
 * these words sends its action's body (plus `target` and `ids` on a
 * resource card: `options.resource`) to its route, and the answer is read as
 * `submitForm` reads a form's. A `confirm` counts as confirmed; a disabled
 * button and one that only opens a page throw, as nothing would be sent.
 */
export async function pressAction(
  harness: PluginTestHarness,
  document: PluginUiDocument,
  label: string,
  options: { resource?: { target: string; id: string } } = {},
): Promise<PluginActionTestResult> {
  const buttons = pluginUiNodes(document.root).filter((node): node is Extract<PluginUiNode, { type: "button" }> => node.type === "button");
  const found = buttons.filter((button) => button.label === label);
  if (found.length !== 1) throw new Error(`The document has ${found.length === 0 ? "no" : "more than one"} button ${JSON.stringify(label)} (its buttons: ${buttons.map((button) => button.label).join(", ") || "none"}).`);
  const [button] = found;
  if (button!.disabled) throw new Error(`The button ${JSON.stringify(label)} is disabled: staff cannot press it.`);
  if (button!.action.kind !== "route") throw new Error(`The button ${JSON.stringify(label)} sends nothing to your app: its action is ${button!.action.kind}.`);
  return sendAction(harness, button!.action, {}, options.resource);
}

/** What the dashboard does with a form's or button's action: its body and the dashboard's own keys to the declared route, the answer read. */
async function sendAction(
  harness: PluginTestHarness,
  action: PluginUiRouteAction,
  own: Record<string, unknown>,
  resource: { target: string; id: string } | undefined,
): Promise<PluginActionTestResult> {
  const method = action.method ?? "POST";
  const declared = harness.manifest.routes.admin.find((entry) => entry.name === action.route);
  if (!declared || !(declared.methods as readonly string[]).includes(method)) {
    throw new Error(`The document sends ${method} to admin route ${action.route}, which the manifest does not declare: the dashboard sends nothing.`);
  }
  // The dashboard's own keys win over anything the app put in `body`.
  const sent = { ...(action.body ?? {}), ...own, ...(resource ? { target: resource.target, ids: [resource.id] } : {}) };
  const run = await harness.route("admin", action.route, { method, subpath: action.subpath ?? "", body: sent });
  const read = readActionResult((run.value as { body?: unknown } | null)?.body);
  if (!read.ok) throw new Error(`Admin route ${action.route} answered no action result the dashboard can read (ui.result): ${read.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`);
  return { sent, run, result: read.result };
}

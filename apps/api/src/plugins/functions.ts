// Function points (packages/plugin-sdk/docs/apps.md, "Extension points" 2): checkout
// asks every active plugin that implements a point, in the merchant's order
// (`functionRunOrder`; with none set, manifest priority), and
// merges what comes back (core checkout/app-functions.ts). This is the runner
// it calls. With no active implementation the cost is one indexed read that
// returns nothing (or none: checkout passes the registrations it already
// read in its own batch).
//
// Failure policy (manifest `onError`): a throw, timeout or invalid answer
// leaves the app out (`skip`, the default), or, for an app registered with
// `block` at cart.validate or checkout.payment_methods, stops the run with
// `PluginFunctionsBlockedError` (checkout then refuses with the store's
// buyer-safe message). Each failed answer counts toward the app's circuit at
// that point (core plugins/function-circuit.ts): after repeated failures the
// circuit opens, checkout applies the same policy without calling the app,
// and the staff are told; a good answer closes it. An invalid answer is the
// app's to fix, however seldom it comes: the staff hear of it once a day, by
// the app's name, and the app's page says it until a good answer
// (`invalidAnswerNotice`).
//
// Declared reads (manifest `reads`, core checkout/app-reads.ts): each app
// gets its own as `input.reads`, from the request's reads cache (filled by
// the checkout facts batch) or read now in one batch for every app at the
// point. Reads over their bounds count as a failed answer. A
// checkout.discounts or cart.validate answer's `commit` entries become
// checked `AppObjectCommit`s the order commit writes at the revisions read.
// A commit the platform cannot take (an undeclared or per-line read, a key
// with no id, an invalid record) is a failed answer, under the failure
// policy: a discount must never apply without the write that pays for it,
// and a hold that cannot be taken blocks when the store approved it so.
//
// Contact (cart.validate `contact`): each field reaches an app only with its
// protected-data scope, projected from the schema's marks exactly as the
// API's responses are (protected-data.ts); every other app reads it null.
//
// One budget per request (`CHECKOUT_APP_BUDGET_MS`): checkout passes one
// deadline to every point it runs, so the waves (transform, line prices,
// validate/discounts/shipping, payment methods) share it and each gets what
// is left, never a fresh per-app cap. A run gets the lesser of its own cap
// and what is left; an app reached after the budget is spent is not called
// and takes its failure policy exactly as a timeout would (left out). An
// approved blocking app is outside the budget: before the waves run, each
// approved blocking app's full cap is reserved out of the checkout's ceiling
// (`CHECKOUT_APP_CEILING_MS`) and optional apps share only what is left
// (`optionalAppBudget`, down to zero), so a healthy blocking app always gets
// its whole cap and is refused only by its own timeout, never by time other
// apps spent. A budget cut never counts as a wall-time breach; it
// counts toward the app's circuit only when the app had its share of the
// budget (`checkoutAppShare`) when it started and still did not answer, so a
// hanging app is tripped while an app merely reached late is not. Each one
// left out or cut is written to the app's log so the staff see it.
//
// Storefront extensions (manifest `storefront.extensions`) render through
// this runner under PLUGIN_EXTENSION_RUN: an app runs for a UI slot it
// declares and the grant approved, with the reads that slot declares.
//
// Customer roles (customer-roles.ts): the cart is built once for every app,
// so `cart.customer.roles` is filled in here per app, each app only its own.
// They are read once (one indexed read for every app at the point, or once
// per checkout request through `roles`) and only when a signed-in buyer
// meets at least one app that runs: a guest or a store without app functions
// reads nothing more.

import { appVisibleLineProperties } from "@scalius/shared/line-properties";
import type { Database } from "@scalius/database/client";
import { getDb } from "@scalius/database/client";
import {
  clearFunctionInflight,
  FUNCTION_CIRCUIT,
  functionCircuitDirty,
  functionCircuitOpen,
  functionHung,
  functionSuspect,
  listActiveFunctionPlugins,
  markFunctionInflight,
  orderFunctionRegistrations,
  PluginError,
  PLUGIN_STAFF_NOTICE_KEPT_MS,
  recordFunctionFailure,
  recordFunctionSuccess,
  recordFunctionRefusal,
  functionFailureRecord,
  type FunctionFailure,
  clearFunctionRefusals,
  functionRefusalDue,
  functionRefusalDirty,
  stopPlugin,
  type RegisteredPlugin,
} from "@scalius/core/modules/plugins";
import { prepareAppObjectCommit, ObjectError } from "@scalius/core/modules/objects";
import {
  appReadContextOfInput,
  createAppReadsCache,
  NO_APP_FUNCTION_READS,
  type AppFunctionReadRequest,
  type AppFunctionReadResult,
  type AppReadsCache,
} from "@scalius/core/modules/checkout";
import type { AppObjectCommit } from "@scalius/shared/checkout-app-facts";
import {
  PLUGIN_EXTENSION_RUN,
  buyerUiLinesSchema,
  buyerUiOrderLinesSchema,
  BUYER_UI_ORDER_LINES_MAX_BYTES,
  fitBuyerUiOrderLines,
  functionInputProtectedPaths,
  pluginRunSchemas,
  pluginRunSource,
  type FunctionReadDeclaration,
  type PluginFunctionInput,
  type PluginFunctionOutput,
  type PluginRunPoint,
} from "@scalius/shared/plugins";
import type { PluginCustomerRole } from "@scalius/shared/plugins/customer-roles";
import { functionClock } from "@scalius/shared/plugins/function-reads";
import { CHECKOUT_APP_BUDGET_MS, PLUGIN_FUNCTION_WALL_MS } from "@scalius/shared/plugins/app-limits";
import { grantedProtectedData, redactProtectedData } from "@scalius/shared/plugins/protected-data";
import type { PluginHost, PluginHostOptions } from "./host";

export interface PluginFunctionResult<P extends PluginRunPoint> {
  pluginId: string;
  priority: number;
  output: PluginFunctionOutput<P>;
  /** checkout.discounts and cart.validate: the writes of read records this answer commits with the order. */
  commits?: AppObjectCommit[];
}

/** The input with `contact` narrowed to the protected-data categories the app's grant reveals. */
function withGrantedContact(input: Record<string, unknown>, point: PluginRunPoint, installation: RegisteredPlugin["installation"]): Record<string, unknown> {
  if (!input.contact) return input;
  const paths = functionInputProtectedPaths(point);
  return redactProtectedData(structuredClone(input), paths, grantedProtectedData(installation.grant?.scopes ?? []));
}

/** An app registered with `onError: "block"` could not answer: checkout must stop. */
export class PluginFunctionsBlockedError extends Error {
  constructor(readonly point: PluginRunPoint, readonly pluginIds: string[]) {
    super(`Checkout is paused: ${pluginIds.join(", ")} could not answer ${point}.`);
    this.name = "PluginFunctionsBlockedError";
  }
}

/** One signed-in buyer's roles by app: what a request reads once for its function runs. */
export type FunctionCustomerRoles = (customerId: string, pluginIds: readonly string[]) => Promise<ReadonlyMap<string, PluginCustomerRole[]>>;

/** The signed-in buyer of a function input's cart (null for guests and carts without one). */
function cartCustomerId(input: unknown): string | null {
  const cart = (input as { cart?: { customer?: { id?: unknown } | null } | null } | null)?.cart;
  const id = cart?.customer?.id;
  return typeof id === "string" ? id : null;
}

/** The input with `cart.customer.roles` set to one app's roles. */
function withCustomerRoles(input: Record<string, unknown>, roles: readonly PluginCustomerRole[]): Record<string, unknown> {
  const cart = input.cart as { customer?: Record<string, unknown> | null } | null | undefined;
  if (!cart?.customer) return input;
  return { ...input, cart: { ...cart, customer: { ...cart.customer, roles: roles.map((entry) => ({ role: entry.role, ref: entry.ref })) } } };
}

/** One app's accepted checkout attributes (`<app id>.<key>`), out of every active app's. */
function ownAttributes(attributes: Readonly<Record<string, string>>, pluginId: string): Record<string, string> {
  const prefix = `${pluginId}.`;
  return Object.fromEntries(Object.entries(attributes).filter(([key]) => key.startsWith(prefix)));
}

/**
 * The input with `cart.attributes` narrowed to one app's own answers. Buyer
 * answers are free text the buyer gave one app (a gift message), so another
 * app's function never reads them: reading them would be a declared,
 * consented read, which the platform does not offer. Core cart facts stay.
 */
function withOwnCartAttributes(input: Record<string, unknown>, pluginId: string): Record<string, unknown> {
  const cart = input.cart as { attributes?: Record<string, string>; lines?: Array<{ properties?: Record<string, string>; inputRevisions?: Record<string, unknown> }> } | null | undefined;
  if (!cart?.attributes && !cart?.lines) return input;
  return {
    ...input,
    cart: {
      ...cart,
      ...(cart.attributes ? { attributes: ownAttributes(cart.attributes, pluginId) } : {}),
      // Line inputs are the same kind of answer: the merchant's inputs and this
      // app's own (`checkout.lineInputs`), never another app's.
      ...(cart.lines ? { lines: cart.lines.map((line) => line.properties ? {
        ...line,
        properties: ownLineProperties(line.properties, pluginId),
        ...(line.inputRevisions ? { inputRevisions: ownLineProperties(line.inputRevisions, pluginId) } : {}),
      } : line) } : {}),
    },
  };
}

/** A line's properties as one app sees them: unscoped (the merchant's) keys and its own `<app id>.<key>` ones. */
function ownLineProperties<T>(properties: Readonly<Record<string, T>>, pluginId: string): Record<string, T> {
  return Object.fromEntries(appVisibleLineProperties(Object.entries(properties).map(([key, value]) => ({ key, value })), pluginId).map(({ key, value }) => [key, value]));
}

/**
 * What a checkout request spends on apps in all (ms): about what a buyer waits
 * for a total before leaving, far inside the Worker's own limits. Approved
 * blocking apps' caps are reserved out of it first; optional apps share the
 * rest. Only blocking apps whose caps alone pass it (more than four at full
 * caps, each one the merchant approved to stop checkout) make a request
 * longer: by their caps, never by optional apps.
 */
export const CHECKOUT_APP_CEILING_MS = CHECKOUT_APP_BUDGET_MS + 2 * PLUGIN_FUNCTION_WALL_MS;

/**
 * The optional apps' budget: the ceiling less every approved blocking app's
 * cap (`blockingCapsMs`), at most `budgetMs`, down to zero (they are then
 * left out by their own policy).
 */
export function optionalAppBudget(budgetMs: number, ceilingMs: number, blockingCapsMs: number): number {
  return Math.max(0, Math.min(budgetMs, ceilingMs - blockingCapsMs));
}
/** Below this, an app is not started: it could not answer before the budget ends. */
const MIN_RUN_MS = 25;

/**
 * An app's share of a request's budget: what it must have had when it started
 * for a budget cut to count toward its circuit. `apps` is how many apps the
 * request may run; the share leaves room for one more than them.
 */
export function checkoutAppShare(budgetMs: number, apps: number): number {
  return Math.min(PLUGIN_FUNCTION_WALL_MS, Math.floor(budgetMs / (Math.max(0, apps) + 1)));
}

/** Plugins asked at once; each is CPU-bound and wall-limited, so a few in flight bound latency. */
const CONCURRENCY = 4;
/** Sandboxed runs one request has in flight at once, across every point it runs. */
export const SANDBOX_CONCURRENCY = 4;

/**
 * One request's sandboxed function runs: up to SANDBOX_CONCURRENCY at once,
 * so checkout latency does not grow with every added app. Answers merge in the
 * merchant's order (`functionRunOrder`), never in the order they arrive.
 *
 * A sandboxed run is marked in flight before it starts and cleared after
 * (function-circuit.ts). A run that holds the thread (a busy loop the
 * isolate's CPU limit does not end, as local development's Worker Loader
 * enforces none) freezes every run beside it, so after the restart each of
 * their marks is stale. A mark therefore says whether its run shared the
 * request with another app's sandboxed run: a stale shared mark makes the app
 * a suspect, which runs alone (no other sandboxed run beside it) with a mark
 * that says so; a stale mark of a run alone names the app that never
 * returned, and that app is stopped. An innocent app thus costs one run
 * alone, never a stop. A request whose sandboxed runs are all one app's marks
 * them alone. Runs start in arrival order; a suspect's run waits for the runs
 * in flight and holds back the ones after it. Bundled runs are in-process
 * code, never marked, and never wait here. Runs belong to one request
 * (checkout makes one per request; a call without one gets its own), never
 * to the module.
 */
export interface SandboxRuns {
  /** Runs `task` when a slot is free (`alone`: when no other sandboxed run is in flight); `shared` tells it how to mark itself. */
  run<T>(alone: boolean, task: (shared: boolean) => Promise<T>): Promise<T>;
}

/** `apps`: every sandboxed app the request may run (one app alone shares with no one). */
export function createSandboxRuns(apps: Iterable<string>, limit = SANDBOX_CONCURRENCY): SandboxRuns {
  const single = new Set(apps).size <= 1;
  const waiting: Array<{ alone: boolean; start: () => void }> = [];
  let active = 0;
  let exclusive = false;
  const pump = () => {
    while (waiting.length > 0) {
      const head = waiting[0]!;
      if (exclusive || (head.alone ? active > 0 : active >= limit)) return;
      waiting.shift();
      active += 1;
      if (head.alone) exclusive = true;
      head.start();
    }
  };
  return {
    run<T>(alone: boolean, task: (shared: boolean) => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push({
          alone,
          start: () => {
            Promise.resolve()
              .then(() => task(!alone && !single))
              .then(resolve, reject)
              .finally(() => {
                active -= 1;
                if (alone) exclusive = false;
                pump();
              });
          },
        });
        pump();
      });
    },
  };
}

/** An app's declared reads at `point`: its function's, or every read its extensions declare (one `as`, one read). */
function declaredReads(installation: RegisteredPlugin["installation"], point: PluginRunPoint): FunctionReadDeclaration[] {
  if (point !== PLUGIN_EXTENSION_RUN) return installation.manifest.functions.find((fn) => fn.point === point)?.reads ?? [];
  const byName = new Map<string, FunctionReadDeclaration>();
  for (const extension of installation.manifest.storefront.extensions) {
    for (const read of extension.reads) if (!byName.has(read.as)) byName.set(read.as, read);
  }
  return [...byName.values()];
}

/** Whether the approved grant lets the app run at `point` (an extension: at least one approved slot). */
function grantAllows(installation: RegisteredPlugin["installation"], point: PluginRunPoint): boolean {
  return point === PLUGIN_EXTENSION_RUN
    ? (installation.grant?.extensions ?? []).length > 0
    : Boolean(installation.grant?.functions.includes(point));
}

/** The declared reads of these registrations at `point`. */
export function functionReadRequests(registered: readonly RegisteredPlugin[], point: PluginRunPoint): AppFunctionReadRequest[] {
  return registered.flatMap(({ installation }) => {
    const reads = declaredReads(installation, point);
    return reads.length
      ? [{ pluginId: installation.pluginId, point, reads, objects: installation.manifest.objects }]
      : [];
  });
}

/**
 * Runs `point` for every active implementing plugin and returns the valid
 * outputs in the merchant's order (`functionRunOrder`: ranked apps, then
 * manifest priority, then plugin id). A plugin that throws, times
 * out or returns an invalid output is skipped (fail-open) and logged for the
 * merchant. The input is the platform's own and must match the point's
 * schema; a mismatch is a platform bug and throws. A plugin whose approved
 * grant does not include the point never runs.
 */
export async function runPluginFunctions<P extends PluginRunPoint>(
  point: P,
  input: Omit<PluginFunctionInput<P>, "reads">,
  env: Env,
  ctx: ExecutionContext,
  options: {
    db?: Database;
    loaderFor?: PluginHostOptions["loaderFor"];
    /** The point's registrations, already read (checkout reads every point in its own batch). */
    registered?: readonly RegisteredPlugin[];
    /** A host shared by the request's calls (one settings read per plugin). */
    host?: PluginHost;
    /** The request's resolved reads (absent: read here, in one batch). */
    reads?: AppReadsCache;
    /** The request's customer-roles read (absent: read here, once, for the point's apps). */
    roles?: FunctionCustomerRoles;
    /** The request's sandboxed runs, shared by every point it runs (absent: its own for this call). */
    sandboxRuns?: SandboxRuns;
    /** A buyer's checkout: `cart.validate` answers count toward the app's refusal streak (function-circuit.ts). */
    countRefusals?: boolean;
    /** The store's default language: an app's translatable settings fall back to it after the buyer's. */
    defaultLocale?: string | null;
    /** Epoch ms the request's app budget ends (checkout-functions.ts); absent: each run has only its own cap. */
    deadline?: number;
    /** With `deadline`: an app's share of the budget (`checkoutAppShare`). */
    budgetShare?: number;
    /**
     * A run outside the order's own path (an offer price for a cart line):
     * never blocking, and neither its failures nor its successes touch the
     * app's failure circuit (it is still marked in flight: a hung run is a hang).
     */
    uncounted?: boolean;

  } = {},
): Promise<Array<PluginFunctionResult<P>>> {
  const db = options.db ?? getDb(env);
  // The merchant's order: runs and answers merge in it, whatever order the answers arrive in.
  const registered = orderFunctionRegistrations((options.registered ?? await listActiveFunctionPlugins(db, point))
    .filter((registration) => registration.name === point && grantAllows(registration.installation, point)));
  if (registered.length === 0) return [];

  // The cart's line facts carry every app's inputs: each app's own are checked after they are scoped to it.
  const { lines: lineFacts, orderLines: orderLineFacts, ...unscoped } = input as Record<string, unknown> & { lines?: unknown; orderLines?: unknown };
  const checked = pluginRunSchemas(point).input.safeParse(point === PLUGIN_EXTENSION_RUN ? unscoped : input);
  if (!checked.success) {
    throw new TypeError(`runPluginFunctions(${point}) received an input that does not match the point's schema.`);
  }
  const host = options.host ?? await (async () => {
    const { PluginHost } = await import("./host");
    return new PluginHost({ env, ctx, db, ...(options.loaderFor ? { loaderFor: options.loaderFor } : {}) });
  })();
  const requests = functionReadRequests(registered, point);
  const readsCache = requests.length > 0 ? options.reads ?? createAppReadsCache(db) : null;
  // One clock for the call: every app's `input.now` and its list reads `from: "now"`.
  const clock = functionClock();
  const readContext = { ...appReadContextOfInput(checked.data), now: clock };
  // A signed-in buyer's roles, by app: one read for every app at the point, when the first app runs.
  const customerId = cartCustomerId(checked.data);
  let rolesByApp: Promise<ReadonlyMap<string, PluginCustomerRole[]>> | null = null;
  const rolesOf = async (pluginId: string): Promise<PluginCustomerRole[] | null> => {
    if (!customerId) return null;
    const apps = registered.map((registration) => registration.installation.pluginId);
    rolesByApp ??= options.roles
      ? options.roles(customerId, apps)
      : import("./customer-roles").then(({ pluginCustomerRolesByApp }) => pluginCustomerRolesByApp(db, customerId, apps));
    return (await rolesByApp).get(pluginId) ?? [];
  };
  const sandboxRuns = options.sandboxRuns
    ?? createSandboxRuns(registered.filter((registration) => registration.installation.source !== "bundled").map((registration) => registration.installation.pluginId));
  const results: Array<PluginFunctionResult<P> | null> = new Array(registered.length).fill(null);
  const blocked: string[] = [];
  const deadline = options.deadline;
  const nowSeconds = Math.floor(Date.now() / 1000);
  // Circuit bookkeeping runs after the answer (function-circuit.ts): it never delays checkout.
  const settle = (work: Promise<unknown>) => ctx.waitUntil(work.catch(() => console.warn(`[plugins] function circuit write failed`)));
  let next = 0;
  const worker = async () => {
    while (next < registered.length) {
      const index = next;
      next += 1;
      const registration = registered[index]!;
      const { installation, priority } = registration;
      const declaration = installation.manifest.functions.find((fn) => fn.point === point);
      // Only an approved grant lets an app pause checkout.
      const blocking = !options.uncounted && declaration?.onError === "block" && Boolean(installation.grant?.blockingFunctions.some((blockingPoint) => blockingPoint === point));
      const fail = () => {
        if (blocking) blocked.push(installation.pluginId);
      };
      // An approved blocking app is outside the budget: its cap was reserved before the waves.
      const appDeadline = blocking ? undefined : deadline;
      const budgetSpentForApp = () => appDeadline !== undefined && appDeadline - Date.now() < MIN_RUN_MS;
      // The request's budget was spent before this app ran: its policy, as a timeout, and its log says so.
      const leftOut = () => {
        fail();
        settle(host.incident(installation, `function:${point}`, `Not called: this checkout's ${CHECKOUT_APP_BUDGET_MS} ms for apps was spent by the apps before it.${blocking ? " It is approved as blocking, so checkout was refused." : " Checkout went on without it."}`));
      };
      // One more failed answer toward the circuit (never for a run outside the order's path).
      // A blocking one refused this checkout: it counts as a refusal with the failure's words,
      // in the host's words (the app's own text stays in its log), so Home, checkout readiness and
      // the app's page say since when and how (function-circuit.ts).
      const count = (failure: FunctionFailure) => {
        if (options.uncounted) return;
        const invalid = failure === "invalid_answer";
        if (invalid) host.noticeStaff(installation, point, invalidAnswerNotice(installation.manifest.name, point, blocking));
        settle(recordFunctionFailure(db, { pluginId: installation.pluginId, point }).then((state) => (
          state.opened ? noticeOpenCircuit(db, env, host, installation, point, state, blocking, !invalid) : undefined
        )));
        if ((blocking || invalid) && functionRefusalDue(registration.refusals, nowSeconds)) {
          settle(recordFunctionRefusal(db, { pluginId: installation.pluginId, point, reason: functionFailureRecord(failure) }));
        }
      };
      // A failed answer: the failure policy now, and a count toward the circuit.
      const failed = (failure: FunctionFailure) => {
        fail();
        count(failure);
      };
      // An app sees only its own buyer answers: `cart.attributes` keeps the
      // `<app id>.<key>` entries of this app, never another app's.
      let scopedInput = withOwnCartAttributes(checked.data as Record<string, unknown>, installation.pluginId);
      // An extension sees only the reads its own slot declares.
      let readNames: ReadonlySet<string> | null = null;
      if (point === PLUGIN_EXTENSION_RUN) {
        const buyer = checked.data as PluginFunctionInput<typeof PLUGIN_EXTENSION_RUN>;
        const extension = installation.manifest.storefront.extensions.find((entry) => entry.target === buyer.target);
        if (!extension || !installation.grant?.extensions.includes(buyer.target)) continue;
        readNames = new Set(extension.reads.map((read) => read.as));
        const prefix = `${installation.pluginId}.`;
        const own = ownAttributes(buyer.attributes, installation.pluginId);
        scopedInput = { ...scopedInput, attributes: Object.fromEntries(Object.entries(own).map(([key, value]) => [key.slice(prefix.length), value])) };
        // The cart's lines: of the apps' inputs, only this app's own, by its own keys, held to the
        // bounds one app's facts keep. Facts that do not fit leave out this app's blocks alone, logged.
        if (Array.isArray(lineFacts)) {
          const own = buyerUiLinesSchema.safeParse(lineFacts.map((line: { inputs?: Array<{ key: string }> }) => ({
            ...line,
            inputs: (line.inputs ?? []).filter((each) => each.key.startsWith(prefix)).map((each) => ({ ...each, key: each.key.slice(prefix.length) })),
          })));
          if (!own.success) {
            const issue = own.error.issues[0];
            settle(host.incident(installation, pluginRunSource(point, checked.data), `The cart's line facts for this app do not fit (${issue?.path.join(".") || "lines"}: ${issue?.message ?? "invalid"}); its blocks were left out.`));
            continue;
          }
          scopedInput = { ...scopedInput, lines: own.data };
        }
        // An order's rows: likewise, of the apps' line answers only this app's own, by its own keys.
        if (Array.isArray(orderLineFacts)) {
          // The rows that fit one app's bound, in order: the app draws under those (the rest are logged).
          const fitted = fitBuyerUiOrderLines(orderLineFacts.map((line: { inputs?: Array<{ key: string }> }) => ({
            ...line,
            inputs: (line.inputs ?? []).filter((each) => each.key.startsWith(prefix)).map((each) => ({ ...each, key: each.key.slice(prefix.length) })),
          })));
          if (fitted.dropped > 0) {
            settle(host.incident(installation, pluginRunSource(point, checked.data), `The order's last ${fitted.dropped} rows do not fit this app's facts (${BUYER_UI_ORDER_LINES_MAX_BYTES / 1024} KiB); it draws under the rows before them.`));
          }
          const own = buyerUiOrderLinesSchema.safeParse(fitted.rows);
          if (!own.success) {
            const issue = own.error.issues[0];
            settle(host.incident(installation, pluginRunSource(point, checked.data), `The order's row facts for this app do not fit (${issue?.path.join(".") || "orderLines"}: ${issue?.message ?? "invalid"}); its blocks were left out.`));
            continue;
          }
          scopedInput = { ...scopedInput, orderLines: own.data };
        }
      }
      // A per-line slot's offers: only this app's own inputs' (`<app id>.<key>`), never another app's.
      if (point === "cart.line_prices" && Array.isArray((scopedInput as { offers?: unknown }).offers)) {
        const offers = (scopedInput as { offers: Array<{ key: string }> }).offers.filter((offer) => offer.key.startsWith(`${installation.pluginId}.`));
        scopedInput = { ...scopedInput, offers };
      }
      // A run alone that never returned (it held its thread): stop the app rather than freeze the store again.
      // A stopped app neither answers nor blocks, so it is left out here too.
      if (functionHung(registration.circuit, nowSeconds)) {
        await stopHungApp(db, env, host, installation, point);
        continue;
      }
      // A shared run that never returned: this app, or one beside it, held the thread. It runs alone to tell.
      const suspect = functionSuspect(registration.circuit, nowSeconds);
      // An open circuit: the failure policy at once, without calling the app (or logging again).
      if (functionCircuitOpen(registration.circuit, nowSeconds)) {
        fail();
        continue;
      }
      if (budgetSpentForApp()) {
        leftOut();
        continue;
      }
      // Each app sees only the roles it granted, and only the contact fields its grant reveals.
      const roles = await rolesOf(installation.pluginId);
      if (roles) scopedInput = withCustomerRoles(scopedInput, roles);
      scopedInput = withGrantedContact(scopedInput, point, installation);
      const wantsReads = readNames ? readNames.size > 0 : Boolean(declaration?.reads?.length);
      const read: AppFunctionReadResult = readsCache && wantsReads
        ? await readsCache.get(requests, readContext, installation.pluginId, point)
        : NO_APP_FUNCTION_READS;
      if (!read.ok) {
        await host.incident(installation, pluginRunSource(point, scopedInput), `${read.reason} The function did not run.`);
        failed("call_refused");
        continue;
      }
      const reads = readNames ? Object.fromEntries(Object.entries(read.reads).filter(([as]) => readNames.has(as))) : read.reads;
      const invoke = () => host.invokeFunction(installation, point, { ...scopedInput, reads, now: clock }, {
        defaultLocale: options.defaultLocale ?? null,
        ...(appDeadline !== undefined ? { deadline: appDeadline } : {}),
      });
      // What the app had left of the budget when it started: a cut after its share is its own failure.
      let hadAtStart = Number.POSITIVE_INFINITY;
      // A sandboxed run is marked in flight first (function-circuit.ts): if it never returns, the next checkout knows,
      // and the mark says whether other apps' runs shared the request with it (then it only names a suspect).
      const outcome = installation.source === "bundled" ? await (async () => {
        if (appDeadline !== undefined) hadAtStart = appDeadline - Date.now();
        return invoke();
      })() : await sandboxRuns.run(suspect, async (shared) => {
        // The wait for a slot may have spent the budget: no mark, no run.
        if (budgetSpentForApp()) return null;
        // Every sandboxed run is marked in flight, an offer run too: hang detection is not failure counting.
        await markFunctionInflight(db, { pluginId: installation.pluginId, point, shared });
        if (appDeadline !== undefined) hadAtStart = appDeadline - Date.now();
        const answer = await invoke();
        await clearFunctionInflight(db, { pluginId: installation.pluginId, point }).catch(() => console.warn("[plugins] function in-flight clear failed"));
        return answer;
      });
      if (!outcome) {
        leftOut();
        continue;
      }
      if (!outcome.ok || !outcome.value) {
        // A run the platform cut short for its own reasons (the app was just updated or stopped,
        // the request's app budget ran out) is no failure of the app's; the host logged it.
        const ownFault = !(outcome.failure === "outdated" || outcome.failure === "inactive" || outcome.failure === "budget")
          || (outcome.failure === "budget" && hadAtStart >= (options.budgetShare ?? Number.POSITIVE_INFINITY));
        if (ownFault) failed(outcome.failure === "timeout" || outcome.failure === "budget" ? "timed_out" : outcome.failure === "invalid" ? "invalid_answer" : outcome.failure === "error" ? "threw" : "could_not_run");
        else fail();
        continue;
      }
      if (!options.uncounted && functionCircuitDirty(registration.circuit)) settle(recordFunctionSuccess(db, { pluginId: installation.pluginId, point }));
      // A buyer's checkout the app refused counts (at most once every few minutes); one it accepted ends the streak.
      if (options.countRefusals && point === "cart.validate") {
        const refusal = (outcome.value as { errors?: Array<{ message?: unknown }> }).errors?.[0];
        if (refusal) {
          if (functionRefusalDue(registration.refusals, nowSeconds)) {
            settle(recordFunctionRefusal(db, { pluginId: installation.pluginId, point, reason: typeof refusal.message === "string" ? refusal.message : "" }));
          }
        } else if (functionRefusalDirty(registration.refusals)) {
          settle(clearFunctionRefusals(db, { pluginId: installation.pluginId, point }));
        }
      }
      const result: PluginFunctionResult<P> = { pluginId: installation.pluginId, priority, output: outcome.value };
      const commit = (outcome.value as { commit?: Array<{ as: string; record: unknown }> }).commit;
      if (commit?.length) {
        const prepared = await prepareCommits(host, installation, point, read, commit);
        if (!prepared) {
          failed("invalid_answer");
          continue;
        }
        result.commits = prepared;
      }
      results[index] = result;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, registered.length) }, worker));
  if (blocked.length > 0) throw new PluginFunctionsBlockedError(point, blocked.sort());
  return results.filter((result): result is PluginFunctionResult<P> => result !== null);
}

/** The answer's commits as the order will write them, or null (logged) when the platform cannot take one. */
async function prepareCommits(
  host: PluginHost,
  installation: RegisteredPlugin["installation"],
  point: PluginRunPoint,
  read: Extract<AppFunctionReadResult, { ok: true }>,
  commits: ReadonlyArray<{ as: string; record: unknown }>,
): Promise<AppObjectCommit[] | null> {
  const refuse = async (reason: string) => {
    await host.incident(installation, `function:${point}`, `${reason} The answer was skipped.`);
    return null;
  };
  const prepared: AppObjectCommit[] = [];
  const seen = new Set<string>();
  for (const commit of commits) {
    if (seen.has(commit.as)) return refuse(`The answer commits ${commit.as} twice.`);
    seen.add(commit.as);
    const target = read.targets[commit.as];
    if (!target) return refuse(`A commit names ${commit.as}, which is not a single-key object read of this function with a record id (a guest's customer read, an empty attribute or hop, a per-line or custom-field read).`);
    const declaration = installation.manifest.objects[target.object];
    if (!declaration) return refuse(`Storage object ${target.object} is not declared.`);
    if (point !== "checkout.discounts" && point !== "cart.validate") return refuse(`${point} answers commit nothing.`);
    try {
      prepared.push(prepareAppObjectCommit({
        pluginId: installation.pluginId,
        point,
        object: target.object,
        declaration,
        id: target.id,
        expectedRevision: target.revision,
        record: commit.record,
        context: target.context,
      }));
    } catch (error) {
      if (error instanceof PluginError || error instanceof ObjectError) return refuse(`The commit record for ${commit.as} was refused: ${error.message}`);
      throw error;
    }
  }
  return prepared;
}

/** What buyers go without while an app's answers there cannot be used, as staff read it: "<app>'s discounts are not applied". */
const UNUSED_ANSWER: Record<PluginRunPoint, string> = {
  "cart.transform": "changes to carts are not applied",
  "cart.line_prices": "prices are not applied",
  "cart.validate": "order checks are not applied",
  "checkout.discounts": "discounts are not applied",
  "checkout.shipping_rates": "delivery rates are not applied",
  "checkout.payment_methods": "payment rules are not applied",
  [PLUGIN_EXTENSION_RUN]: "parts of the store's pages are not shown",
};

/** The staff notice of an answer refused as invalid: the app was built for another release of the store, or has a fault, so it stays until the app changes. */
function invalidAnswerNotice(name: string, point: PluginRunPoint, blocking: boolean) {
  const why = "The app needs an update: its answers are not ones this store can use.";
  return {
    title: blocking ? `${name} is stopping orders` : `${name}'s ${UNUSED_ANSWER[point]}`,
    body: blocking
      ? `${why} It is approved to stop checkout, so orders wait for it. Update it, or on its page let checkout continue when it fails, or pause it.`
      : `${why} Until then buyers shop without them.`,
    repeatMs: PLUGIN_STAFF_NOTICE_KEPT_MS,
  };
}

/**
 * A function's circuit just opened (function-circuit.ts): the app's log says
 * so and the staff are told, once per opening (`push`: not where they already
 * hear of its invalid answers once a day). A blocking function keeps
 * checkout refusing meanwhile, so the notice names the way out.
 */
async function noticeOpenCircuit(
  db: Database,
  env: Env,
  host: PluginHost,
  installation: RegisteredPlugin["installation"],
  point: PluginRunPoint,
  state: { failures: number; openUntil: number | null },
  blocking: boolean,
  push: boolean,
): Promise<void> {
  const name = installation.manifest.name;
  const minutes = Math.round(FUNCTION_CIRCUIT.openSeconds / 60);
  const consequence = blocking
    ? "It is approved as blocking, so checkout refuses orders until it answers again. Update the app, or on its page let checkout continue when it fails, or pause it."
    : "Checkout goes on without it meanwhile.";
  await host.incident(
    installation,
    `function:${point}`,
    `${point} failed ${state.failures} times; checkout stops calling it for ${minutes} minutes, then tries it once. ${consequence}`,
  );
  if (!push) return;
  try {
    const { resolveDashboardLink, sendAdminPushNotice } = await import("@scalius/core/modules/notifications");
    await sendAdminPushNotice(db, env, {
      title: blocking ? `${name} is blocking checkout` : `${name} is paused at checkout`,
      body: `Its ${point} answer kept failing. ${consequence}`,
      link: resolveDashboardLink(env, `/admin/apps/${installation.pluginId}`),
      data: { pluginId: installation.pluginId, notificationType: "plugin_function_circuit" },
    });
  } catch {
    console.warn(`[plugins] ${installation.pluginId} circuit notice failed`);
  }
}

/**
 * A sandboxed function run never returned (function-circuit.ts): the app is
 * stopped with its reason, its log says why, and the staff are told. Starting
 * it again (after a fix) is the merchant's call.
 */
async function stopHungApp(
  db: Database,
  env: Env,
  host: PluginHost,
  installation: RegisteredPlugin["installation"],
  point: PluginRunPoint,
): Promise<void> {
  const reason = `Its ${point} function started and never returned, holding the store's Worker. It was stopped so it cannot freeze checkout again.`;
  const stopped = await stopPlugin(db, installation.pluginId, reason).catch(() => false);
  if (!stopped) return;
  await host.incident(installation, `function:${point}`, reason);
  try {
    const { resolveDashboardLink, sendAdminPushNotice } = await import("@scalius/core/modules/notifications");
    await sendAdminPushNotice(db, env, {
      title: `${installation.manifest.name} was stopped`,
      body: `Its ${point} answer never came back. Fix the app, then start it again.`,
      link: resolveDashboardLink(env, `/admin/apps/${installation.pluginId}`),
      data: { pluginId: installation.pluginId, notificationType: "plugin_stopped" },
    });
  } catch {
    console.warn(`[plugins] ${installation.pluginId} stop notice failed`);
  }
}

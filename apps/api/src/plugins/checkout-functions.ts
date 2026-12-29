// The apps a checkout request asks (core checkout/app-functions.ts): built
// once per request from the active function registrations the request
// already read in its own batch, so a store with no app implementing a point
// pays nothing beyond that empty read. Outputs are memoized per point and
// input for the request (the same quote gives the same app outcome), never
// across requests. Order placement builds its own and runs the apps again.
//
// Pacing (`APP_PACED_POINTS`): the points an anonymous caller can call again
// and again to make apps run, the pricing and validation ones, count once per
// request against the buyer: a signed-in buyer by their customer id
// (`APP_RUNS_PER_BUYER_MINUTE`), otherwise their address
// (`APP_RUNS_PER_ADDRESS_MINUTE`, sized for a carrier NAT or an agent platform
// that many buyers share). A request with neither (an address the storefront
// did not forward) is never paced on a shared key. Over the pace the point
// takes its apps' failure policy as a timeout would: the apps are left out, and
// an approved blocking app refuses checkout with the store's words; the page
// itself never fails. Buyer UI (receipts, account pages), order placement (its
// own IP and phone limits), staff work and declaration reads are never paced.

import { detachedExecutionContext } from "../utils/execution-context";
import type { Database } from "@scalius/database/client";
import {
  orderFunctionRegistrations,
  resolveActiveFunctionRegistrations,
  writePluginLogs,
  type ActiveFunctionRegistrationRow,
  type RegisteredPlugin,
} from "@scalius/core/modules/plugins";
import {
  CHECKOUT_APP_UNAVAILABLE_REASON,
  createAppReadsCache,
  readCheckoutCopy,
  type CheckoutAppFunctionResult,
  type CheckoutAppFunctions,
} from "@scalius/core/modules/checkout";
import { ValidationError } from "@scalius/core/errors";
import { functionUsesPaymentMethod, PAYMENT_METHOD_FUNCTION_POINTS, PLUGIN_EXTENSION_RUN, PLUGIN_FUNCTION_POINTS, type PluginFunctionInput, type PluginFunctionPoint, type PluginRunPoint } from "@scalius/shared/plugins";
import { writePluginNotices, type PluginHost, type PluginHostOptions } from "./host";
import { prepareBuyerUiBlocks } from "./buyer-ui";
import { BUYER_UI_BLOCKS_MAX, BUYER_UI_LINE_BLOCKS_MAX, BUYER_UI_RESPONSE_MAX_BYTES, type BuyerUiBlock } from "@scalius/shared/plugins/buyer-ui";
import { isStorefrontUiLineSlot, STOREFRONT_UI_SLOT_PAGES } from "@scalius/shared/plugins/storefront-protocol";
import { CHECKOUT_APP_BUDGET_MS, PLUGIN_FUNCTION_WALL_MS } from "@scalius/shared/plugins/app-limits";
import { CHECKOUT_APP_CEILING_MS, checkoutAppShare, optionalAppBudget, createSandboxRuns, functionReadRequests, PluginFunctionsBlockedError, runPluginFunctions, type FunctionCustomerRoles } from "./functions";
import type { PluginCustomerRole } from "@scalius/shared/plugins/customer-roles";
import { withBuyerUploadBounds } from "@scalius/shared/buyer-uploads";
import { readWorkerVersion } from "@scalius/shared/cache-generation";
import { localizedCheckoutAttributes, localizedPurchaseOptions, pluginTextChain } from "@scalius/shared/plugins/manifest-text";
import { appLineInputsInLanguage } from "@scalius/shared/plugins/line-input-text";
import { isStoreLocale, presenceLocale } from "@scalius/shared/translations";
import { getTrustedClientIpFromRequest } from "../utils/client-ip";
import { isWithinRateLimit } from "../utils/rate-limit";

/** The points a caller can repeat to make apps run (pricing and validation); buyer UI is not one. */
const APP_PACED_POINTS: ReadonlySet<PluginRunPoint> = new Set<PluginRunPoint>([
  "cart.transform",
  "cart.line_prices",
  "cart.validate",
  "checkout.discounts",
  "checkout.shipping_rates",
  "checkout.payment_methods",
  "checkout.charges",
  "checkout.deposit",
]);
/** A signed-in buyer's app-running checkout requests a minute: a buyer makes a handful. */
export const APP_RUNS_PER_BUYER_MINUTE = 60;
/**
 * An address's: about 60 buyers checking out at once behind one carrier NAT or
 * one agent platform's egress, at ten app-running requests a minute each.
 */
export const APP_RUNS_PER_ADDRESS_MINUTE = 600;

/** Whether `subject` may run apps now. A limiter fault never stops a checkout. */
export async function appRunsWithinPace(env: Env, subject: string, perMinute: number): Promise<boolean> {
  try {
    return await isWithinRateLimit(env, "RL_STANDARD", "app-functions", subject, perMinute);
  } catch {
    return true;
  }
}

/** Who a paced point counts against: the signed-in buyer, else their address; null when neither is known. */
function paceSubject(env: Env, request: Request, input: unknown): { subject: string; perMinute: number } | null {
  const customerId = (input as { cart?: { customer?: { id?: unknown } | null } | null } | null)?.cart?.customer?.id;
  if (typeof customerId === "string" && customerId) return { subject: `customer:${customerId}`, perMinute: APP_RUNS_PER_BUYER_MINUTE };
  const address = getTrustedClientIpFromRequest(request, env);
  // No forwarded address: every buyer would share one key. Not paced rather than paced together.
  if (!address || address === "unknown") return null;
  return { subject: `address:${address}`, perMinute: APP_RUNS_PER_ADDRESS_MINUTE };
}

export interface CheckoutAppFunctionsOptions {
  env: Env;
  ctx: ExecutionContext | undefined;
  db: Database;
  /** `selectActiveFunctionRegistrations` rows, or already-resolved registrations. */
  registrations: readonly ActiveFunctionRegistrationRow[] | readonly RegisteredPlugin[];
  /** Test seam: replaces the loader choice. */
  loaderFor?: PluginHostOptions["loaderFor"];
  /**
   * The buyer's page language (`requestBuyerLanguage`): the presence the
   * order or quote comes from. Absent: the store's default language.
   */
  language?: string | null;
  /**
   * A buyer's checkout (its quote or its order): `cart.validate` apps count
   * the checkouts they refuse and clear the count on one they accept, so the
   * merchant hears of an app refusing every checkout. Not a cart page's
   * check, where a buyer has yet to answer the app, nor a staff order.
   */
  countRefusals?: boolean;
  /**
   * The buyer's request these apps run for (`c.req.raw` on a buyer's route): its pricing and
   * validation points are paced per buyer (see the file comment). Null for order placement (its
   * own limits), staff and platform work, and reads of app declarations that run nothing.
   */
  buyerRequest: Request | null;
  /** Test seam: the request's app budget (`CHECKOUT_APP_BUDGET_MS`). */
  budgetMs?: number;
  /** Test seam: the request's ceiling for all app work (`CHECKOUT_APP_CEILING_MS`), blocking apps' caps reserved first. */
  ceilingMs?: number;
}

/**
 * The language a checkout request speaks to the buyer: its presence's
 * locale (`bn` for `/bn/`), else the page language the storefront names
 * (`x-storefront-language`), else none (the store's default).
 */
export function requestBuyerLanguage(presence: string | null | undefined, pageLanguage?: string | null): string | null {
  const scoped = presenceLocale(presence);
  if (scoped) return scoped;
  const language = pageLanguage?.trim().toLowerCase().split("-")[0];
  return language && isStoreLocale(language) ? language : null;
}

function isResolved(value: readonly ActiveFunctionRegistrationRow[] | readonly RegisteredPlugin[]): value is readonly RegisteredPlugin[] {
  const first = value[0] as RegisteredPlugin | ActiveFunctionRegistrationRow | undefined;
  // A resolved installation carries its parsed manifest; a raw row its JSON.
  return !first || "manifest" in first.installation;
}

/** A context for plugin work outside a Worker invocation (tests, scripts). */
function contextOf(ctx: ExecutionContext | undefined): ExecutionContext {
  return ctx ?? detachedExecutionContext();
}

/**
 * Offer runs (a per-line slot's prices) back off on their own, apart from the
 * checkout circuit: after an app's offer run fails it is not asked again for
 * `OFFER_BACKOFF_MS` (per isolate), so a broken pricing app costs one run and
 * one log line a window, not one per cart check. Kept for the installation as
 * it failed, under the Worker version as every cache is: an app that was
 * updated or set right is asked at once.
 */
export const OFFER_BACKOFF_MS = 60_000;
/** The most an offer run may take: its own slice, never more than a third of the request's budget left. */
const OFFER_RUN_MS = 300;
const offerBackoff = new Map<string, number>();
const OFFER_BACKOFFS_MAX = 500;
const offerBackoffKey = (env: Env, { pluginId, revision }: RegisteredPlugin["installation"]) => `${readWorkerVersion(env)} ${pluginId} ${revision}`;

export function createCheckoutAppFunctions(options: CheckoutAppFunctionsOptions): CheckoutAppFunctions {
  const active = isResolved(options.registrations)
    ? orderFunctionRegistrations(options.registrations)
    : resolveActiveFunctionRegistrations(options.registrations as readonly ActiveFunctionRegistrationRow[]);
  // The buyer's language: the page's, else the store's default (read with the registrations).
  // Every word an app shows the buyer here falls back through `translationChain()`.
  const defaultLocale = active[0]?.storeLocale?.trim().toLowerCase() || "en";
  const language = options.language ?? defaultLocale;
  const chains = new Map<string, ReturnType<typeof pluginTextChain>>();
  const textOf = (installation: (typeof active)[number]["installation"]) => {
    let chain = chains.get(installation.pluginId);
    if (!chain) chains.set(installation.pluginId, chain = pluginTextChain(installation.manifest.translations, { locale: language, defaultLocale }));
    return chain;
  };
  // Purchase options (manifest `checkout.purchaseOptions`): what a cart line may
  // name, from every app checkout reads (a function or a payment provider: the
  // layout's `purchaseOptions` offers the same); core prices nothing for them.
  const purchaseOptions = [...new Map(active.filter(({ installation }) => installation.grant).map(({ installation }) => [installation.pluginId, { appId: installation.pluginId, options: localizedPurchaseOptions(installation.manifest.checkout?.purchaseOptions ?? [], textOf(installation)) }])).values()]
    .filter((app) => app.options.length > 0);
  // Line inputs (manifest `checkout.lineInputs`): what a cart line may carry
  // beside the product's own inputs, read from the same apps; core prices nothing for them.
  // The labels the buyer sees are the ones the order line freezes: the merchant's
  // words where an input names a setting for them, with their revision.
  const lineInputs = [...new Map(active.filter(({ installation }) => installation.grant).map(({ installation }) => [installation.pluginId, { appId: installation.pluginId, inputs: appLineInputsInLanguage(installation.manifest.checkout?.lineInputs ?? [], { settings: installation.manifest.settings, storedSettings: installation.storedSettings }, textOf(installation), { locale: language, defaultLocale }).map((input) => withBuyerUploadBounds(input)) }])).values()]
    .filter((app) => app.inputs.length > 0);
  const registrations = active
    // The approved grant decides: an app runs only at the points (and UI slots) it was approved for.
    .filter((registration) => registration.name === PLUGIN_EXTENSION_RUN
      ? (registration.installation.grant?.extensions ?? []).length > 0
      : (PLUGIN_FUNCTION_POINTS as readonly string[]).includes(registration.name)
        && registration.installation.grant?.functions.includes(registration.name as PluginFunctionPoint));
  const attributeApps = new Map(registrations.map(({ installation }) => [installation.pluginId, { appId: installation.pluginId, fields: localizedCheckoutAttributes(installation.manifest.checkout?.attributes ?? [], textOf(installation)).map((field) => withBuyerUploadBounds(field)) }]));
  const attributes = [...attributeApps.values()];
  const points = new Set(registrations.map((registration) => registration.name as PluginRunPoint));
  const usesPaymentMethod = registrations.some(({ name, installation }) => PAYMENT_METHOD_FUNCTION_POINTS.some((point) => point === name)
    && functionUsesPaymentMethod(installation.manifest, name));
  if (points.size === 0) return { points, attributes, purchaseOptions, lineInputs, language, buyerUi: async () => [], run: async () => [], report: () => undefined };

  const ctx = contextOf(options.ctx);
  const memo = new Map<string, Promise<unknown[]>>();
  // One budget for the request, from its first app run: every point and wave shares it (functions.ts).
  let deadline: number | null = null;
  // The buyer's pace, once per request, at its first paced point.
  let paced: Promise<boolean> | null = null;
  const withinPace = (point: PluginRunPoint, input: unknown): Promise<boolean> => {
    if (!options.buyerRequest || !APP_PACED_POINTS.has(point)) return Promise.resolve(true);
    const subject = paceSubject(options.env, options.buyerRequest, input);
    if (!subject) return Promise.resolve(true);
    return paced ??= appRunsWithinPace(options.env, subject.subject, subject.perMinute);
  };
  // Every approved blocking app's full cap, reserved before the waves; optional apps share what is left.
  const blockingCapsMs = registrations
    .filter((registration) => registration.installation.grant?.blockingFunctions.some((point) => point === registration.name)
      && registration.installation.manifest.functions.some((fn) => fn.point === registration.name && fn.onError === "block"))
    .reduce((sum, registration) => sum + Math.min(registration.installation.manifest.limits.wallMs, PLUGIN_FUNCTION_WALL_MS), 0);
  const budgetMs = optionalAppBudget(options.budgetMs ?? CHECKOUT_APP_BUDGET_MS, options.ceilingMs ?? CHECKOUT_APP_CEILING_MS, blockingCapsMs);
  const requestDeadline = () => deadline ??= Date.now() + budgetMs;
  const budgetShare = checkoutAppShare(budgetMs, new Set(registrations.map((registration) => registration.installation.pluginId)).size);
  // Points run concurrently; the request's sandboxed runs share one bounded set of slots (functions.ts).
  const sandboxRuns = createSandboxRuns();
  // Declared reads, one cache per request: facts batches fill it, calls read from it.
  const reads = createAppReadsCache(options.db);
  // The signed-in buyer's roles for every app of the request: one read, at the first app run that needs it.
  const roleApps = [...new Set(registrations.map((registration) => registration.installation.pluginId))];
  let rolesRead: { customerId: string; roles: Promise<ReadonlyMap<string, PluginCustomerRole[]>> } | null = null;
  const roles: FunctionCustomerRoles = (customerId) => {
    if (rolesRead?.customerId !== customerId) {
      rolesRead = {
        customerId,
        roles: import("./customer-roles").then(({ pluginCustomerRolesByApp }) => pluginCustomerRolesByApp(options.db, customerId, roleApps)),
      };
    }
    return rolesRead.roles;
  };
  let host: Promise<PluginHost> | null = null;
  const sharedHost = () => {
    host ??= import("./host").then(({ PluginHost }) => new PluginHost({
      env: options.env,
      ctx,
      db: options.db,
      ...(options.loaderFor ? { loaderFor: options.loaderFor } : {}),
    }));
    return host;
  };

  const runtime: CheckoutAppFunctions = {
    points,
    usesPaymentMethod,
    attributes,
    purchaseOptions,
    lineInputs,
    language,
    reads,
    readRequests(wanted) {
      return wanted.flatMap((point) => functionReadRequests(registrations.filter((registration) => registration.name === point), point));
    },
    buyerUiApps(target) {
      return registrations.filter((registration) => registration.name === PLUGIN_EXTENSION_RUN
        && registration.installation.grant?.extensions.includes(target)
        && registration.installation.manifest.storefront.extensions.some((extension) => extension.target === target))
        .map((registration) => registration.installation.pluginId);
    },
    async buyerUi(input) {
      if (!points.has(PLUGIN_EXTENSION_RUN)) return [];
      const slotBlocks: BuyerUiBlock[] = [];
      const lineBlocks: BuyerUiBlock[] = [];
      const cartLines = input.lines ?? [];
      const orderLines = input.orderLines ?? [];
      // The cart's other slots read every line without offer prices; the per-line slot with them.
      const withoutOffers = cartLines.map((entry) => ({ ...entry, inputs: entry.inputs.map((each) => ({ ...each, offers: [] })) }));
      for (const target of input.targets) {
        const perLine = isStorefrontUiLineSlot(target);
        // An order's slots read its rows (`orderLines`), a cart's its lines: a per-line slot draws under them.
        const onOrder = STOREFRONT_UI_SLOT_PAGES[target] === "order";
        const lines: ReadonlyArray<{ lineKey: string }> = onOrder ? orderLines : cartLines;
        const lineKeys = new Set(lines.map((line) => line.lineKey));
        // A per-line slot runs once per app for every line (never once per line), and only for an app that declares it.
        if (perLine && (lines.length === 0 || runtime.buyerUiApps!(target).length === 0)) continue;
        const facts = onOrder
          ? (input.orderLines ? { orderLines: [...orderLines] } : {})
          : perLine ? { lines: [...cartLines] } : input.lines ? { lines: withoutOffers } : {};
        const results = await runtime.run(PLUGIN_EXTENSION_RUN, { target, language: input.language ?? language, locale: input.locale ?? language, currency: input.currency, cart: input.cart ?? null, attributes: input.attributes ?? {}, ...facts, order: input.order ?? null, customer: input.customer ?? (input.cart?.customer ? { id: input.cart.customer.id } : null) });
        for (const result of results) {
          const installation = registrations.find((entry) => entry.installation.pluginId === result.pluginId)!.installation;
          const prefix = `${result.pluginId}.`;
          const values = Object.fromEntries(Object.entries(input.attributes ?? {}).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]));
          const asked = installation.manifest.storefront.extensions.find((extension) => extension.target === target)?.fields;
          const inputs = asked && localizedCheckoutAttributes(asked, textOf(installation), (each) => each.storefront?.fields);
          const block = { appId: result.pluginId, releaseId: installation.bundleSha256, target, attributes: attributeApps.get(result.pluginId)?.fields ?? [], values, ...(inputs ? { inputs } : {}) };
          if (!perLine) {
            if (result.output.ui) slotBlocks.push({ ...block, ui: result.output.ui.root });
            continue;
          }
          // Each line's block, in the cart's order, for lines of this cart only, once each.
          const answered = new Map((result.output.lines ?? []).filter((entry) => entry.ui && lineKeys.has(entry.lineKey)).map((entry) => [entry.lineKey, entry.ui!.root]));
          for (const line of lines) {
            const ui = answered.get(line.lineKey);
            if (ui) lineBlocks.push({ ...block, ui, lineKey: line.lineKey });
          }
        }
      }
      // One answer stays bounded: the slots' blocks first, then the lines', within the bytes a cart check carries.
      let bytes = 0;
      const encoder = new TextEncoder();
      const blocks = [...slotBlocks.slice(0, BUYER_UI_BLOCKS_MAX), ...lineBlocks.slice(0, BUYER_UI_LINE_BLOCKS_MAX)].filter((block) => {
        // UTF-8 bytes, as the answer travels (Bangla text is about three bytes a character).
        bytes += encoder.encode(JSON.stringify(block)).byteLength;
        return bytes <= BUYER_UI_RESPONSE_MAX_BYTES;
      });
      try { return await prepareBuyerUiBlocks(options.db, blocks, registrations, options.env.CDN_DOMAIN_URL, input.order?.orderId); } catch { return []; }
    },
    async runOffers(appIds, given) {
      // Only the named apps' pricing, outside the order's path: never blocking, no circuit, no pace; a failure
      // prices nothing. An app whose offer run failed lately is not asked again until its backoff ends.
      const now = Date.now();
      const owners = registrations.filter((registration) => registration.name === "cart.line_prices" && appIds.has(registration.installation.pluginId)
        && (offerBackoff.get(offerBackoffKey(options.env, registration.installation)) ?? 0) <= now);
      if (owners.length === 0) return [];
      // Its own slice: at most OFFER_RUN_MS and a third of what the request has left, so the blocks keep the rest.
      const left = Math.max(0, requestDeadline() - now);
      const deadline = now + Math.min(OFFER_RUN_MS, Math.floor(left / 3));
      let results: Array<CheckoutAppFunctionResult<"cart.line_prices">> = [];
      try {
        results = (await sharedHost().then((shared) => runPluginFunctions("cart.line_prices", { ...given, language: given.language ?? language }, options.env, ctx, {
          db: options.db, registered: owners, host: shared, reads, roles, sandboxRuns, defaultLocale, deadline, uncounted: true,
        }))).map((result) => ({ ...result, appName: result.pluginId }));
      } catch {
        results = [];
      }
      // An owner without an answer failed (or ran out of its slice): back off, so it is retried (and logged) once a window.
      const answered = new Set(results.map((result) => result.pluginId));
      for (const owner of owners) {
        if (answered.has(owner.installation.pluginId)) continue;
        if (offerBackoff.size >= OFFER_BACKOFFS_MAX) offerBackoff.clear();
        offerBackoff.set(offerBackoffKey(options.env, owner.installation), now + OFFER_BACKOFF_MS);
      }
      return results;
    },
    run<P extends PluginRunPoint>(point: P, given: Omit<PluginFunctionInput<P>, "reads">): Promise<Array<CheckoutAppFunctionResult<P>>> {
      if (!points.has(point)) return Promise.resolve([]);
      // Every run hears the buyer's language (an extension's input already names its page's).
      const input = point === PLUGIN_EXTENSION_RUN ? given : { ...given, language: (given as { language?: string }).language ?? language };
      const key = `${point}\u0000${JSON.stringify(input)}`;
      let pending = memo.get(key) as Promise<Array<CheckoutAppFunctionResult<P>>> | undefined;
      if (!pending) {
        const forPoint = registrations.filter((registration) => registration.name === point);
        const names = new Map(forPoint.map((registration) => [registration.installation.pluginId, registration.installation.manifest.name]));
        // An app the store approved as blocking here: no answer at all must stop checkout too.
        const blocking = forPoint.some((registration) => registration.installation.grant?.blockingFunctions.some((blockingPoint) => blockingPoint === point)
          && registration.installation.manifest.functions.some((fn) => fn.point === point && fn.onError === "block"));
        pending = withinPace(point, input).then(async (allowed) => {
          if (allowed) return true;
          // Over the pace: the apps' failure policy, as a timeout would leave them; the page goes on.
          console.warn(`[plugins] checkout function ${point} paced for this buyer`);
          if (blocking) {
            throw new ValidationError(await readCheckoutCopy(options.db, "checkoutAppUnavailableText"), { reason: CHECKOUT_APP_UNAVAILABLE_REASON });
          }
          return false;
        }).then((allowed) => !allowed ? [] : sharedHost()
          .then((shared) => runPluginFunctions(point, input, options.env, ctx, { db: options.db, registered: forPoint, host: shared, reads, roles, sandboxRuns, defaultLocale, deadline: requestDeadline(), budgetShare, ...(options.countRefusals ? { countRefusals: true } : {}) }))
          .then((results) => results.map((result) => ({ ...result, appName: names.get(result.pluginId) ?? result.pluginId })))
          .catch(async (error: unknown) => {
            // An app the store made blocking could not answer: checkout stops, with the store's words.
            if (!(error instanceof PluginFunctionsBlockedError)) {
              console.error(`[plugins] checkout function ${point} could not run: ${error instanceof Error ? error.name : "error"}`);
            }
            // A blocking app stops checkout whether the app or the platform failed (fail closed).
            if (error instanceof PluginFunctionsBlockedError || blocking) {
              throw new ValidationError(await readCheckoutCopy(options.db, "checkoutAppUnavailableText"), {
                reason: CHECKOUT_APP_UNAVAILABLE_REASON,
              });
            }
            // Otherwise a platform fault must not take checkout down: no app output (fail-open).
            return [];
          }));
        memo.set(key, pending);
      }
      return pending;
    },
    report(pluginId, point, message) {
      // Through the host's one notice limit: a line repeats on every cart check while its cause stays.
      writePluginNotices({
        env: options.env,
        db: options.db,
        pluginId,
        lines: [{ level: "warn", source: `function:${point}`, message }],
        waitUntil: (work) => ctx.waitUntil(work),
        write: (lines) => writePluginLogs(options.db, pluginId, lines).then(() => undefined),
      });
    },
  };
  return runtime;
}

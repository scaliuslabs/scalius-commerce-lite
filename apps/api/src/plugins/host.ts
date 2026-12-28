// The plugin host facade (packages/plugin-sdk/docs/apps.md): picks the loader for an
// installation (bundled in-process, or a sandboxed Dynamic Worker), seeds the
// invocation (identity, store facts, opened settings), races it against the
// manifest's wall time, validates what comes back and writes the plugin's
// log lines plus any incident. A plugin that throws, times out or returns an
// invalid value fails open: the caller gets no output and the merchant sees
// the incident in the plugin's log. Provider operations are the exception:
// they answer with the port's output or raise the port's `ProviderError`, and
// the caller (checkout, delivery, notifications) applies its own policy.
// Create one host per request.

import type { Database } from "@scalius/database/client";
import { getDb } from "@scalius/database/client";
import {
  hasRecentPluginLogLine,
  PLUGIN_STAFF_NOTICE_PREFIX,
  markPluginFailed,
  maskPluginLogText,
  pendingPluginMigrations,
  readPluginRuntimeSettings,
  recordPluginBreach,
  recordPluginMigration,
  writePluginLogs,
  type PluginBreachKind,
  type PluginInstallation,
  type PluginLogInput,
} from "@scalius/core/modules/plugins";
import { isGoneEvent } from "@scalius/shared/gone";
import { MAX_IN_REQUEST_TIMEOUT_MS } from "@scalius/core/integrations/provider-fetch";
import { readWorkerVersion } from "@scalius/shared/cache-generation";
import { storeLimits } from "@scalius/shared/capacity";
import { isWithinRateLimit } from "../utils/rate-limit";
import { readStoreNameAndLanguage } from "@scalius/core/modules/notifications";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { storeTimeZoneOf } from "../utils/store-time-zone";
import {
  checkPluginFunctionOutput,
  pluginRunSource,
  pluginHandlerInventory,
  localizePluginSettingValues,
  validatePluginSettingValues,
  type PluginFunctionOutput,
  type PluginRunPoint,
  type PluginSettingLanguage,
  type PluginLifecycleHook,
} from "@scalius/shared/plugins";
import {
  ProviderError,
  SEND_ANSWER_RULE,
  declaredProviderOperations,
  providerOperationSchemas,
  type ProviderErrorCategory,
  type ProviderKind,
  type ProviderOperation,
  type ProviderOperationInput,
  type ProviderAnswer,
  type ProviderConnection,
} from "@scalius/shared/plugins/providers";
import { salvageProviderAnswer } from "@scalius/shared/plugins/providers/salvage";
import { appTextIn, mapAppText, wordsIn, type AppText, type AppWords } from "@scalius/shared/plugins/reader-text";
import { PROVIDER_PROTECTED_DATA, grantedProtectedData, projectProviderInput } from "@scalius/shared/plugins/protected-data";
import { pluginRouteAnswerProblem, type PluginRouteTextType } from "@scalius/shared/plugins/app-files";
import { checkPluginJobStep, type PluginJobStepInput } from "@scalius/shared/plugins/jobs";
import type { PluginEvent, PluginRouteRequest, PluginRouteResponse, PluginStoreInfo } from "@scalius/plugin-sdk";
import type { PluginBridgeAuthority, PluginBridgeEnvironment, PluginBridgeProps } from "./bridge";
import { BundledLoader } from "./loaders/bundled";
import { SandboxLoader } from "./loaders/sandbox";
import { PluginLoadError, type PluginLoader } from "./loaders/types";
import { PLUGIN_FUNCTION_WALL_MS } from "@scalius/shared/plugins/app-limits";
import type { PluginContextSeed, PluginInvocation, PluginInvocationResult } from "@scalius/plugin-sdk/runtime";

export const PLUGIN_ROUTE_BODY_MAX_BYTES = 1024 * 1024;
const ROUTE_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const ROUTE_FORBIDDEN_HEADERS = /^(?:set-cookie|content-length|transfer-encoding|connection|access-control-.*|strict-transport-security|content-security-policy.*)$/i;

/**
 * Why an invocation did not produce a value: the plugin is not active, the
 * installation was just updated to the deployed build (try again), the
 * platform cannot load it here (no sandbox), its code could not be loaded
 * (the plugin is now failed), it ran out of wall time, it threw, it
 * returned an invalid value, or (provider operations only) its secrets could
 * not be opened.
 */
export type PluginInvocationFailure =
  | "inactive" | "outdated" | "unavailable" | "load_failed" | "timeout" | "error" | "invalid" | "settings_unreadable"
  /** Over its runs a minute (quota), or a job's step stopped by its messages or requests a minute before it sent any; it runs again later. */
  | "limited"
  /** A data update failed; the app is now failed. */
  | "migration_failed"
  /**
   * A checkout function the request's app budget had no time left for (functions.ts,
   * `CHECKOUT_APP_BUDGET_MS`): cut short or never started. Not the app's fault:
   * no breach, no circuit count.
   */
  | "budget";

export interface PluginInvocationOutcome<T = null> {
  ok: boolean;
  value: T | null;
  /** Plain-language reason when not ok (also written to the plugin's log). */
  error: string | null;
  /** Set when not ok. */
  failure?: PluginInvocationFailure;
}

/** What `invokeProvider` answers: sentences read, except a connection test's, which is stored in every language. */
export type HostAnswer<K extends ProviderKind, M extends ProviderOperation<K>> = M extends "testConnection" ? ProviderConnection : ProviderAnswer<K, M>;

export interface PluginHostOptions {
  /** The composed request env (derived secrets, Platform origins). */
  env: Env;
  ctx: ExecutionContext;
  db?: Database;
  /** The staff member's language: provider messages (`AppText`) are read in it. Absent outside a dashboard request: English. */
  language?: string | null;
  /** Test seam: replaces the loader choice. */
  loaderFor?: (installation: PluginInstallation) => PluginLoader;
  /** Store facts supplied by a caller that already read them. */
  store?: () => Promise<PluginStoreInfo>;
}

/**
 * The authority the bridge enforces for one installation: its approved grant,
 * within the manifest, and within the staff member's permissions when one
 * runs it (an admin route).
 */
export function pluginBridgeAuthority(installation: PluginInstallation): PluginBridgeAuthority {
  const grant = installation.grant;
  const manifest = installation.manifest;
  const grantedHosts = new Set(grant?.allowedHosts ?? []);
  const grantedOwners = new Set(grant?.customFieldOwners ?? []);
  return {
    allowedHosts: manifest.allowedHosts.filter((host) => grantedHosts.has(host)),
    ...(manifest.merchantHosts ? { merchantHosts: true } : {}),
    objects: manifest.objects,
    ...(manifest.readAppObjects?.length ? { appObjects: [...manifest.readAppObjects] } : {}),
    customFields: manifest.customFields
      .filter((field) => grantedOwners.has(field.ownerType))
      .map((field) => ({
        ownerType: field.ownerType,
        key: field.key,
        name: field.name,
        type: field.type,
        ...(field.description ? { description: field.description } : {}),
        storefrontVisible: field.storefrontVisible,
        ...(field.to ? { to: field.to } : {}),
      })),
    appName: manifest.name,
    timeline: manifest.admin.timeline.map((entry) => ({ kind: entry.kind, title: entry.title })),
    jobs: (manifest.jobs ?? []).map((job) => job.name),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A route handler's response, normalized; null when it is not a valid response. */
export function validatePluginRouteResponse(surface: "admin" | "public" | "webhooks", value: unknown): PluginRouteAnswer | string {
  const response = (value ?? {}) as PluginRouteResponse;
  if (!isRecord(response)) return "A route returns { status?, headers?, body? }, or file or text in place of body.";
  const extra = Object.keys(response).find((key) => !["status", "headers", "body", "file", "text"].includes(key));
  if (extra) return `Unknown route response property "${extra}".`;
  const problem = pluginRouteAnswerProblem(surface, response);
  if (problem) return problem;
  const status: unknown = response.status ?? 200;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) return "status is an HTTP status from 200 to 599.";
  const headers: Record<string, string> = {};
  if (response.headers !== undefined) {
    if (!isRecord(response.headers)) return "headers is an object of strings.";
    for (const [name, header] of Object.entries(response.headers)) {
      if (typeof header !== "string" || !ROUTE_HEADER_NAME.test(name) || /[\r\n]/.test(header)) return `Invalid header ${name}.`;
      if (ROUTE_FORBIDDEN_HEADERS.test(name)) return `The ${name} header is set by the platform.`;
      headers[name] = header;
    }
  }
  let body: unknown = null;
  if (response.body !== undefined) {
    let json: string | undefined;
    try {
      json = JSON.stringify(response.body);
    } catch {
      return "body must be JSON-serializable.";
    }
    if (json === undefined) return "body must be JSON-serializable.";
    if (new TextEncoder().encode(json).byteLength > PLUGIN_ROUTE_BODY_MAX_BYTES) return "body is at most 1 MiB of JSON.";
    body = JSON.parse(json) as unknown;
  }
  return { status, headers, body, ...(response.file === undefined ? {} : { file: response.file as string }), ...(response.text === undefined ? {} : { text: response.text as PluginRouteAnswer["text"] }) };
}

/** A route's answer, checked: `body` as JSON, or one of the app's files, or text of another type. */
export interface PluginRouteAnswer {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  file?: string;
  text?: { mediaType: PluginRouteTextType; content: string };
}

export class PluginHost {
  private readonly env: Env;
  private readonly ctx: ExecutionContext;
  private readonly db: Database;
  private readonly language: string | null;
  private readonly loaderFor: (installation: PluginInstallation) => PluginLoader;
  private storeInfo: Promise<PluginStoreInfo> | null = null;
  private readonly storeSource: (() => Promise<PluginStoreInfo>) | undefined;
  private readonly settings = new Map<string, Promise<Awaited<ReturnType<typeof readPluginRuntimeSettings>>>>();
  /** Installations (id@revision) whose data updates ran or were found current in this host. */
  private readonly migrated = new Set<string>();
  private readonly migratedVersions = new Map<string, number>();

  constructor(options: PluginHostOptions) {
    this.env = options.env;
    this.ctx = options.ctx;
    this.db = options.db ?? getDb(options.env);
    this.language = options.language ?? null;
    this.storeSource = options.store;
    const bridgeEnvironment: PluginBridgeEnvironment = {
      env: this.env,
      ctx: this.ctx,
      db: () => this.db,
      composedEnv: async () => this.env,
    };
    const bundled = new BundledLoader(bridgeEnvironment);
    const sandbox = new SandboxLoader(this.env, this.ctx);
    this.loaderFor = options.loaderFor ?? ((installation) =>
      installation.source === "bundled" ? bundled : sandbox);
  }

  async invokeFunction<P extends PluginRunPoint>(
    installation: PluginInstallation,
    point: P,
    input: unknown,
    options: {
      /** The store's default language: translatable settings fall back to it after the buyer's (`input.language`). */
      defaultLocale?: string | null;
      /** Epoch ms the request's app budget ends: the run gets what is left of it, if less than its own cap. */
      deadline?: number;
    } = {},
  ): Promise<PluginInvocationOutcome<PluginFunctionOutput<P>>> {
    const wallMs = Math.min(installation.manifest.limits.wallMs, PLUGIN_FUNCTION_WALL_MS);
    const source = pluginRunSource(point, input);
    // The app's translatable settings in the buyer's language, as its words reach the buyer.
    const buyerLanguage = typeof (input as { language?: unknown } | null)?.language === "string" ? (input as { language: string }).language : null;
    const settingsLanguage = buyerLanguage ? { locale: buyerLanguage, defaultLocale: options.defaultLocale || buyerLanguage } : null;
    const outcome = await this.run(installation, { kind: "function", point, input }, source, wallMs, {}, settingsLanguage, options.deadline);
    if (!outcome.ok) return failed(outcome);
    const checked = checkPluginFunctionOutput(point, outcome.value, { language: buyerLanguage });
    if (!checked.ok) {
      await this.incident(installation, source, checked.message);
      return { ok: false, value: null, error: checked.message, failure: "invalid" };
    }
    // A label the store drew in its own neutral word instead: the answer stands, the app is told after the request.
    if (checked.notices) this.notice(installation, source, checked.notices);
    return { ok: true, value: checked.value, error: null };
  }

  /**
   * One operation of an app provider, as the port defines it: the input is
   * the platform's own (a mismatch is a platform bug and throws), the answer
   * is validated, and every failure becomes the port's `ProviderError`: the
   * provider's own category, `retryable` + `uncertain` for a timeout, a
   * throw or an invalid answer (it may have acted), `misconfigured` when the
   * app cannot run (inactive, not approved, unreadable secrets, no sandbox).
   * Messages are masked against the app's secrets and read in the staff
   * member's language; a connection test keeps every language, because its
   * outcome is stored and read again (`provider-connection.ts`).
   */
  async invokeProvider<K extends ProviderKind, M extends ProviderOperation<K>>(
    installation: PluginInstallation,
    kind: K,
    providerId: string,
    operation: M,
    input: ProviderOperationInput<K, M>,
    options: { wallMs?: number } = {},
  ): Promise<HostAnswer<K, M>> {
    const source = `provider:${providerId}.${operation}`;
    const declaration = installation.manifest.providers.find((provider) => provider.id === providerId && provider.kind === kind);
    if (!declaration) throw new ProviderError("misconfigured", `${installation.manifest.name} does not provide this ${kind} provider.`);
    if (!installation.grant?.providers.includes(kind)) {
      throw new ProviderError("misconfigured", `${installation.manifest.name} is not approved to provide ${kind}.`);
    }
    if (!declaredProviderOperations(declaration).includes(operation)) {
      throw new ProviderError("misconfigured", `${declaration.name} does not support ${operation}.`, { code: "provider_unsupported" });
    }
    const schemas = providerOperationSchemas(kind, operation)!;
    const checked = schemas.input.safeParse(input);
    if (!checked.success) throw new TypeError(`invokeProvider(${kind}.${operation}) received an input that does not match the port.`);
    // Buyer contact data (H5): a port that needs it runs only with its scopes
    // approved; optional fields leave the store only when granted.
    const granted = grantedProtectedData(installation.grant.scopes);
    const ungranted = PROVIDER_PROTECTED_DATA[kind].required.filter((category) => !granted.has(category));
    if (ungranted.length > 0) {
      throw new ProviderError("misconfigured", `${installation.manifest.name} is not approved to receive buyers' ${ungranted.join(", ")}.`, {
        code: "provider_customer_data_not_approved",
      });
    }
    const projected = projectProviderInput(kind, operation, checked.data, granted);

    const wallMs = Math.min(installation.manifest.limits.wallMs, options.wallMs ?? Number.POSITIVE_INFINITY);
    const outcome = await this.run(
      installation,
      { kind: "provider", provider: providerId, operation, input: projected },
      source,
      wallMs,
      { provider: { kind } },
    );
    if (!outcome.ok) throw providerFailure(outcome, declaration.name, this.language);
    const parsed = schemas.output.safeParse(outcome.value);
    if (!parsed.success) {
      const salvaged = salvageProviderAnswer(kind, operation, outcome.value);
      if (salvaged) {
        // The courier has acted: what can be read of its answer counts, and the author hears once what could not.
        this.notice(installation, source, [`The ${operation} answer does not fit at ${salvaged.fields.join(", ")}: the store goes on without it.`]);
        return answerFor(salvaged.answer, this.language) as HostAnswer<K, M>;
      }
      const issue = parsed.error.issues[0];
      // The path only: an invalid answer can hold provider payloads or buyer data.
      const rule = issue?.message === SEND_ANSWER_RULE ? `: ${SEND_ANSWER_RULE}` : "";
      await this.incident(installation, source, `Invalid ${operation} answer${issue ? ` at ${issue.path.join(".") || "(root)"}` : ""}${rule}.`);
      throw new ProviderError("retryable", `${declaration.name} returned an invalid answer.`, { uncertain: true, code: "provider_invalid_response" });
    }
    if (operation !== "testConnection") return answerFor(parsed.data, this.language) as HostAnswer<K, M>;
    const said = parsed.data as { ok: boolean; message?: AppText };
    if (said.message === undefined) return said as HostAnswer<K, M>;
    // The service's own words, and services quote the key they refuse: masked like the app's errors and logs.
    const { secrets } = await this.seed(installation, false);
    return { ...said, message: mapAppText(said.message, (words) => maskPluginLogText(words, secrets)) } as HostAnswer<K, M>;
  }

  async invokeEvent(installation: PluginInstallation, event: PluginEvent): Promise<PluginInvocationOutcome> {
    const outcome = await this.run(installation, { kind: "event", event }, `event:${event.topic}`, installation.manifest.limits.wallMs);
    return outcome.ok ? { ok: true, value: null, error: null } : failed(outcome);
  }

  async invokeRoute(
    installation: PluginInstallation,
    surface: "admin" | "public" | "webhooks",
    name: string,
    request: PluginRouteRequest,
    options: {
      operator?: { userId: string };
    } = {},
  ): Promise<PluginInvocationOutcome<PluginRouteAnswer>> {
    const source = `route:${surface}/${name}`;
    // The person an admin route runs for: each call of the run asks what they may do now (bridge.ts, api-call.ts).
    const operator = surface === "admin" ? options.operator : undefined;
    const outcome = await this.run(
      installation,
      { kind: "route", surface, name, request },
      source,
      installation.manifest.limits.wallMs,
      operator ? { operator } : {},
    );
    if (!outcome.ok) return failed(outcome);
    const response = validatePluginRouteResponse(surface, outcome.value);
    if (typeof response === "string") {
      await this.incident(installation, source, `Invalid route response: ${response}`);
      return { ok: false, value: null, error: response, failure: "invalid" };
    }
    return { ok: true, value: response, error: null };
  }

  async invokeCron(installation: PluginInstallation, name: string, scheduledAt: string): Promise<PluginInvocationOutcome> {
    const outcome = await this.run(installation, { kind: "cron", name, scheduledAt }, `cron:${name}`, installation.manifest.limits.wallMs);
    return outcome.ok ? { ok: true, value: null, error: null } : failed(outcome);
  }

  /**
   * One step of a background job (jobs.ts): the app's `jobs[name]` handler
   * with the job and the state the step before returned. The answer is
   * validated (`checkPluginJobStep`); an invalid one fails as `invalid`.
   */
  async invokeJob(
    installation: PluginInstallation,
    job: PluginJobStepInput,
  ): Promise<PluginInvocationOutcome<Extract<ReturnType<typeof checkPluginJobStep>, { ok: true }>["value"]>> {
    const source = `job:${job.name}`;
    const outcome = await this.run(installation, { kind: "job", name: job.name, job }, source, installation.manifest.limits.wallMs, { step: { step: `${job.id}:${job.step}`, startedAt: Date.now() } });
    if (!outcome.ok) return failed(outcome);
    const checked = checkPluginJobStep(outcome.value);
    if (!checked.ok) {
      await this.incident(installation, source, `Invalid step result: ${checked.message}`);
      return { ok: false, value: null, error: checked.message, failure: "invalid" };
    }
    return { ok: true, value: checked.value, error: null };
  }

  async invokeLifecycle(
    installation: PluginInstallation,
    hook: PluginLifecycleHook,
    options: { keepData?: boolean; feature?: string } = {},
  ): Promise<PluginInvocationOutcome> {
    const source = options.feature ? `lifecycle:${hook}:${options.feature}` : `lifecycle:${hook}`;
    const outcome = await this.run(installation, { kind: "lifecycle", hook, keepData: options.keepData, feature: options.feature }, source.slice(0, 80), installation.manifest.limits.wallMs);
    return outcome.ok ? { ok: true, value: null, error: null } : failed(outcome);
  }

  // ── internals ──────────────────────────────────────────────────────────

  private runtimeSettings(installation: PluginInstallation) {
    const key = `${installation.pluginId}@${installation.revision}`;
    let settings = this.settings.get(key);
    if (!settings) {
      settings = readPluginRuntimeSettings(installation, this.env.CREDENTIAL_ENCRYPTION_KEY);
      this.settings.set(key, settings);
    }
    return settings;
  }

  private store(): Promise<PluginStoreInfo> {
    if (this.storeSource) {
      this.storeInfo ??= this.storeSource();
      return this.storeInfo;
    }
    this.storeInfo ??= Promise.all([readStoreNameAndLanguage(this.db), readStoreCurrency(this.db)]).then(([identity, currency]) => ({
      name: identity.name ?? "",
      url: this.env.STOREFRONT_URL?.trim() || null,
      currency: currency.code,
      decimalPlaces: currency.decimalPlaces,
      timezone: storeTimeZoneOf(this.env),
      locale: identity.language === "bn" ? "bn-BD" : "en",
    }));
    return this.storeInfo;
  }

  private async seed(installation: PluginInstallation, needsStore: boolean): Promise<{ seed: PluginContextSeed; secrets: string[]; unreadable: string[] }> {
    const [settings, store] = await Promise.all([
      this.runtimeSettings(installation),
      needsStore ? this.store() : Promise.resolve(null),
    ]);
    const secrets = installation.manifest.settings
      .filter((field) => field.type === "secret")
      .map((field) => settings.values[field.key])
      .filter((value): value is string => typeof value === "string" && value.length > 0);
    return {
      seed: {
        plugin: { id: installation.pluginId, version: installation.version },
        store: store ?? { name: "", url: null, currency: "", decimalPlaces: 0, timezone: storeTimeZoneOf(this.env), locale: "en" },
        settings: settings.values,
        objects: [...Object.keys(installation.manifest.objects), ...(installation.manifest.readAppObjects ?? [])],
        // The handler of an event that is gone stays listed: what a release is handed does not move when the platform stops sending one.
        inventory: pluginHandlerInventory({
          ...installation.manifest,
          events: installation.declaredManifest.events.filter((name) => installation.manifest.events.includes(name) || isGoneEvent(name)),
        }, installation.declaredManifest),
        features: installation.features,
      },
      secrets,
      unreadable: settings.unreadableSecrets,
    };
  }

  private bridgeProps(installation: PluginInstallation, mode: BridgeMode): PluginBridgeProps {
    const caps = storeLimits().plugins;
    return {
      pluginId: installation.pluginId,
      version: installation.version,
      authority: pluginBridgeAuthority(installation),
      limits: {
        subrequests: caps.subrequests,
        storageFull: installation.storageBytes >= caps.storageBytes,
        storageBytes: caps.storageBytes,
        breachesBeforeStop: caps.breachesBeforeStop,
      },
      ...(mode.provider ? { provider: mode.provider } : {}),
      ...(mode.operator ? { operator: mode.operator } : {}),
      ...(mode.step ? { step: mode.step } : {}),
    };
  }

  /**
   * Runs the app's data updates that have not run yet (`manifest.migrations`
   * above `migratedVersion`), each once, in order, recording each one. Stops
   * at the first failure and reports it; the caller decides what follows (an
   * update rolls back, a lazy run marks the app failed).
   */
  async runPendingMigrations(
    installation: PluginInstallation,
  ): Promise<{ ok: true; ran: number[] } | { ok: false; ran: number[]; version: number; error: string }> {
    const key = `${installation.pluginId}@${installation.revision}`;
    const ran: number[] = [];
    if (this.migrated.has(key)) return { ok: true, ran };
    const done = this.migratedVersions.get(installation.pluginId) ?? installation.migratedVersion;
    for (const migration of pendingPluginMigrations(installation.manifest, done)) {
      const started = Date.now();
      const outcome = await this.run(
        installation,
        { kind: "migration", version: migration.version },
        `migration:${migration.version}`,
        installation.manifest.limits.wallMs,
      );
      if (!outcome.ok) return { ok: false, ran, version: migration.version, error: outcome.error };
      await recordPluginMigration(this.db, {
        pluginId: installation.pluginId,
        version: migration.version,
        pluginVersion: installation.version,
        durationMs: Date.now() - started,
      });
      this.migratedVersions.set(installation.pluginId, migration.version);
      ran.push(migration.version);
    }
    this.migrated.add(key);
    return { ok: true, ran };
  }

  /**
   * Loads the installed code and checks it against the manifest (handlers,
   * identity, bundle hash) without running app code: the load check of an
   * update, so a release that cannot load is rolled back at once.
   */
  async checkLoads(installation: PluginInstallation): Promise<PluginInvocationOutcome> {
    const outcome = await this.run(installation, { kind: "check" }, "load-check", Math.min(installation.manifest.limits.wallMs, 5_000));
    return outcome.ok ? { ok: true, value: null, error: null } : failed(outcome);
  }

  /**
   * A run past its wall time. Only a function's counts toward stopping the app:
   * it reaches no outside service, so the time is its own. Every other kind of
   * run mostly waits for somebody else's server, and a slow one must not take
   * every gateway, courier and SMS service of the app with it: the run is ended
   * and logged as ever, and staff hear it, once an hour per app.
   */
  private async overWallTime(installation: PluginInstallation, invocation: PluginInvocation, detail: string, lines: PluginLogInput[]): Promise<void> {
    if (invocation.kind === "function") return this.overLimit(installation, invocation, "wall_time", detail, lines);
    // A failed data update or load check stops or rolls back the app and says so itself.
    if (invocation.kind === "migration" || invocation.kind === "check") return;
    this.noticeStaff(installation, "wall_time", slowServiceNotice(installation.manifest.name));
  }

  /**
   * A run past a limit: a breach (repeated breaches stop the app), except a
   * function the merchant approved as blocking. Stopping that app would drop
   * a check the merchant asked to run on every order; its run fails (the
   * checkout is refused) and the app's log says why, and it never counts.
   */
  private async overLimit(installation: PluginInstallation, invocation: PluginInvocation, kind: PluginBreachKind, detail: string, lines: PluginLogInput[]): Promise<void> {
    const blocking = invocation.kind === "function" && (installation.grant?.blockingFunctions ?? []).some((point) => point === invocation.point);
    if (blocking) {
      lines.push({ level: "warn", source: "host", message: `${detail} (a blocking function: not counted as a breach).` });
      // Staff hear it, once an hour per app and point, after the request: the checkouts it refuses are theirs to act on.
      this.noticeStaff(installation, invocation.point, {
        title: `${installation.manifest.name} is refusing checkouts`,
        body: `Its ${invocation.point} check ran past its limit, so checkouts that need it are refused. Update the app, or on its page let checkout continue when it fails, or pause it.`,
      });
      return;
    }
    await this.breach(installation, kind, detail);
  }

  /** Records a limit breach; repeated breaches stop the app (safety.ts) and tell the staff. */
  private async breach(installation: PluginInstallation, kind: PluginBreachKind, detail: string): Promise<void> {
    try {
      const outcome = await recordPluginBreach(this.db, installation.pluginId, {
        kind,
        detail,
        threshold: storeLimits().plugins.breachesBeforeStop,
      });
      if (outcome.stopped) await noticeStoppedPlugin(this.db, this.env, installation);
    } catch {
      console.warn(`[plugins] ${installation.pluginId} breach record failed`);
    }
  }

  private async run(
    installation: PluginInstallation,
    invocation: PluginInvocation,
    source: string,
    requestedWallMs: number,
    mode: BridgeMode = {},
    /** A buyer's run: translatable settings read in this language (`localizePluginSettingValues`). */
    settingsLanguage: PluginSettingLanguage | null = null,
    /** A checkout function's request budget (epoch ms): the timer is what is left of it when shorter. */
    deadline?: number,
  ): Promise<RunOutcome> {
    if (installation.status !== "active") {
      return { ok: false, value: null, error: `${installation.pluginId} is not active.`, failure: "inactive" };
    }
    const caps = storeLimits().plugins;
    const wallMs = Math.min(requestedWallMs, caps.wallMs);
    // Runs the app starts or that come from outside are paced per app; checkout
    // functions and provider operations are paced by the platform.
    if (invocation.kind === "event" || invocation.kind === "cron" || invocation.kind === "route" || invocation.kind === "job") {
      if (!(await pluginWithinInvocationRate(this.env, installation.pluginId, caps.invocationsPerMinute))) {
        // Refused, never a breach: anyone who can reach a public route could stop the app
        // that way. Its log says so once an hour, not once a refused call.
        const error = `${installation.manifest.name} is over its ${caps.invocationsPerMinute} runs a minute; try again shortly.`;
        writePluginNotices({
          env: this.env,
          db: this.db,
          pluginId: installation.pluginId,
          lines: [{ level: "warn", source: "quota", message: `Runs past ${caps.invocationsPerMinute} a minute were refused. They do not count toward stopping the app.` }],
          waitUntil: (work) => this.ctx.waitUntil(work),
          write: (fresh) => writePluginLogs(this.db, installation.pluginId, fresh).then(() => undefined),
        });
        return { ok: false, value: null, error, failure: "limited" };
      }
    }
    // Data updates run before the app's first run of a new version. Functions are
    // pure and never wait.
    if (invocation.kind !== "function" && invocation.kind !== "migration" && invocation.kind !== "check"
      && pendingPluginMigrations(installation.manifest, this.migratedVersions.get(installation.pluginId) ?? installation.migratedVersion).length > 0) {
      const migrated = await this.runPendingMigrations(installation);
      if (!migrated.ok) {
        const reason = `Data update ${migrated.version} failed: ${migrated.error}`;
        await markPluginFailed(this.db, installation.pluginId, reason);
        return { ok: false, value: null, error: reason, failure: "migration_failed" };
      }
    }
    const seeded = await this.seed(installation, invocation.kind !== "function" && invocation.kind !== "check");
    const { secrets, unreadable } = seeded;
    const seed = settingsLanguage
      ? { ...seeded.seed, settings: localizePluginSettingValues(installation.manifest.settings, seeded.seed.settings, installation.storedSettings, settingsLanguage) }
      : seeded.seed;
    const lines: PluginLogInput[] = [];
    if (unreadable.length > 0) {
      lines.push({ level: "warn", source: "host", message: `Secret settings could not be opened: ${unreadable.join(", ")}.` });
    }
    // A provider never runs with credentials it cannot read or settings the
    // merchant has not completed (fail closed).
    if (mode.provider && (unreadable.length > 0 || !validatePluginSettingValues(installation.manifest.settings, seed.settings).ok)) {
      const error = unreadable.length > 0
        ? "The app's credentials could not be opened; save them again."
        : "The app's settings are incomplete.";
      await this.writeLogs(installation, [...lines, { level: "error", source: "host", message: `${source}: ${error}` }], secrets);
      return { ok: false, value: null, error, failure: "settings_unreadable" };
    }
    // The request's app budget, when it ends before this run's own cap, sets the timer;
    // a run it cuts short is the budget's, not a breach of the app's limit.
    const budgetMs = deadline === undefined ? Number.POSITIVE_INFINITY : Math.floor(deadline - Date.now());
    if (budgetMs <= 0) {
      const spent = `${source} did not run: checkout's time for apps was spent.`;
      await this.writeLogs(installation, [...lines, { level: "warn", source: "host", message: spent }], secrets);
      return { ok: false, value: null, error: spent, failure: "budget" };
    }
    const timerMs = Math.min(wallMs, budgetMs);
    const budgetCut = timerMs < wallMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PluginTimeoutError(timerMs)), timerMs);
    });
    let result: PluginInvocationResult | null = null;
    let error: string | null = null;
    let failure: PluginInvocationFailure = "error";
    try {
      const running = this.loaderFor(installation).invoke({ installation, invocation, seed, bridgeProps: this.bridgeProps(installation, mode) });
      // Nobody may be waiting any more (a closed tab, a time limit), but what an outside service
      // just answered may exist nowhere else: a booking, a renewed one-use token. The other two
      // kinds reach no service.
      if (invocation.kind !== "function" && invocation.kind !== "check") this.ctx.waitUntil(untilOver(running, wallMs + HELD_PAST_LIMIT_MS));
      result = await Promise.race([running, timeout]);
    } catch (thrown) {
      if (thrown instanceof PluginTimeoutError && budgetCut) {
        error = `${source} was stopped after ${timerMs} ms: checkout's time for apps ran out.`;
        failure = "budget";
      } else if (thrown instanceof PluginTimeoutError) {
        error = `${source} exceeded its ${wallMs} ms wall-time limit.`;
        failure = "timeout";
        await this.overWallTime(installation, invocation, `${source} ran longer than ${wallMs} ms`, lines);
      } else if (thrown instanceof PluginLoadError && thrown.outdated) {
        // The deployment carries a newer build: bring the installation in
        // step (bundled-sync.ts); the next call runs the new version under
        // the grant it had (new access waits for approval).
        const { syncBundledPlugin } = await import("./bundled-sync");
        const synced = await syncBundledPlugin(this.db, installation.pluginId).catch(() => null);
        error = synced
          ? `${installation.pluginId} was updated to ${synced.version}${synced.status === "active" ? "" : ` and is ${synced.status}`}.`
          : thrown.message;
        failure = synced ? "outdated" : "load_failed";
        if (!synced) await markPluginFailed(this.db, installation.pluginId, thrown.message);
      } else if (thrown instanceof PluginLoadError) {
        error = thrown.message;
        failure = thrown.markFailed ? "load_failed" : "unavailable";
        if (thrown.markFailed) await markPluginFailed(this.db, installation.pluginId, thrown.message);
      } else {
        error = `${source} failed: ${thrown instanceof Error ? thrown.name : "error"}.`;
        // The sandbox enforces CPU and calls per run itself and throws when one runs out.
        const limit = isolateLimitOf(thrown);
        if (limit) {
          error = `${source} went over its ${limit === "cpu" ? "CPU time" : "calls per run"} limit.`;
          await this.overLimit(installation, invocation, limit, `${source} ran out of ${limit === "cpu" ? "CPU time" : "calls"}`, lines);
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    let provider: RunProviderError | undefined;
    if (result) {
      for (const line of result.logs) lines.push({ level: line.level, source, message: line.message, fields: line.fields });
      if (result.droppedLogs > 0) lines.push({ level: "warn", source: "host", message: `${result.droppedLogs} log lines past the limit were dropped.` });
      if (!result.ok) {
        error = (result.error?.text ? appTextIn(result.error.text) : result.error?.message) ?? `${source} failed.`;
        if (result.error?.code === "plugin_handlers_mismatch" || result.error?.code === "plugin_identity_mismatch") {
          await markPluginFailed(this.db, installation.pluginId, error);
          failure = "load_failed";
        } else if (result.error?.category) {
          provider = {
            category: result.error.category,
            uncertain: result.error.uncertain === true,
            code: result.error.code,
            text: mapAppText(result.error.text ?? result.error.message, (words) => maskPluginLogText(words, secrets)),
          };
        } else if (invocation.kind === "job" && result.error?.code === "rate_limited" && !result.error.uncertain) {
          failure = "limited";
        }
      }
    }
    if (error) lines.push({ level: failure === "outdated" ? "info" : failure === "budget" || failure === "limited" ? "warn" : "error", source: "host", message: `${source}: ${error}` });
    await this.writeLogs(installation, lines, secrets);
    if (!error) return { ok: true, value: result?.value ?? null, error: null };
    return { ok: false, value: null, error: maskPluginLogText(error, secrets), failure, ...(provider ? { provider } : {}) };
  }

  /** A refusal of the app's output, logged for the merchant (masked against the app's secrets). */
  async incident(installation: PluginInstallation, source: string, message: string): Promise<void> {
    const { secrets } = await this.seed(installation, false);
    await this.writeLogs(installation, [{ level: "error", source: "host", message: `${source}: ${message}` }], secrets);
  }

  /**
   * What the store changed in an answer it kept (a label drawn in its own
   * word), or could not draw of a route's answer (routes.ts), logged for the
   * app as a warning after the request (`waitUntil`): a checkout never waits on it. A notice repeats on every run while the
   * app's words stay, so each line (app, function point and words) is written
   * at most once per `PLUGIN_NOTICE_REPEAT_MS`: once per isolate by memory,
   * across isolates by the app's log itself (`hasRecentPluginLogLine`, as the
   * storefront's incidents are), keeping its real incidents in its log.
   */
  notice(installation: PluginInstallation, source: string, messages: readonly string[], now = Date.now()): void {
    writePluginNotices({
      env: this.env,
      db: this.db,
      pluginId: installation.pluginId,
      lines: messages.map((message) => ({ level: "warn" as const, source: "host", message: `${source}: ${message}` })),
      waitUntil: (work) => this.ctx.waitUntil(work),
      write: async (fresh) => {
        const { secrets } = await this.seed(installation, false);
        await writePluginLogs(this.db, installation.pluginId, fresh, { secrets });
      },
      now,
    });
  }

  /**
   * A staff notice about one app (its function point, its `jobs`, its slow
   * runs), through the one notice limit (`writePluginNotices`): after the
   * request, at most once per `repeatMs` (`PLUGIN_NOTICE_REPEAT_MS`) per app and
   * line. The app's log line it writes (in English) is the record the limit reads
   * across isolates; the push follows it, in the store's language where the
   * notice has it.
   */
  noticeStaff(installation: PluginInstallation, point: string, notice: { title: AppWords; body: AppWords; repeatMs?: number }, now = Date.now()): void {
    writePluginNotices({
      env: this.env,
      db: this.db,
      pluginId: installation.pluginId,
      lines: [{ level: "warn", source: "host", message: `${PLUGIN_STAFF_NOTICE_PREFIX}${wordsIn(notice.title)} (${point}).` }],
      waitUntil: (work) => this.ctx.waitUntil(work),
      write: async (fresh) => {
        await writePluginLogs(this.db, installation.pluginId, fresh);
        const { resolveDashboardLink, sendAdminPushNotice } = await import("@scalius/core/modules/notifications");
        const language = typeof notice.title === "string" ? null : (await this.store()).locale;
        await sendAdminPushNotice(this.db, this.env, {
          title: wordsIn(notice.title, language),
          body: wordsIn(notice.body, language),
          link: resolveDashboardLink(this.env, `/admin/apps/${installation.pluginId}`),
          data: { pluginId: installation.pluginId, notificationType: "plugin_function_failing", point },
        });
      },
      now,
      repeatMs: notice.repeatMs,
    });
  }

  private async writeLogs(installation: PluginInstallation, lines: PluginLogInput[], secrets: string[]): Promise<void> {
    if (lines.length === 0) return;
    try {
      await writePluginLogs(this.db, installation.pluginId, lines, { secrets });
    } catch {
      console.warn(`[plugins] ${installation.pluginId} log write failed`);
    }
  }
}

/** What staff are told when an app's run outlasted its wall time: the app stays on. */
function slowServiceNotice(name: string) {
  return {
    title: { en: `${name}: its service is slow to answer`, bn: `${name}: সেবাটি উত্তর দিতে দেরি করছে` },
    body: {
      en: "A booking, payment or message may not have gone through. The app stays on. If this passes, you need to do nothing; if it keeps happening, check the app's log.",
      bn: "কোনো বুকিং, পেমেন্ট বা মেসেজ নাও হয়ে থাকতে পারে। অ্যাপটি চালু আছে। ঠিক হয়ে গেলে আপনাকে কিছু করতে হবে না; বারবার হলে অ্যাপের লগ দেখুন।",
    },
  };
}

/** The same notice line is written again only after this long (per app, function point and words). */
export const PLUGIN_NOTICE_REPEAT_MS = 60 * 60 * 1000;
/** How many notice lines an isolate remembers before it starts over (its log check still holds across), under the Worker version as every cache is. */
const PLUGIN_NOTICES_REMEMBERED = 1_000;
const recentNotices = new Map<string, number>();

/**
 * The one way the host tells an app's log something a run did not fail on
 * (a label drawn in the store's word, an add-on charged other than answered):
 * each line (app, its source, its words) at most once per
 * `PLUGIN_NOTICE_REPEAT_MS`, once per isolate by memory and across isolates
 * by the app's log itself (`hasRecentPluginLogLine`), written after the
 * request (`waitUntil`), never awaited by a checkout. One that could not be
 * written is forgotten again. A notice repeats on
 * every run while its cause stays; without this limit it would write a row
 * on every cart check and push the app's real incidents out of its log.
 */
export function writePluginNotices(input: {
  env: Env;
  db: Database;
  pluginId: string;
  lines: readonly PluginLogInput[];
  waitUntil: (work: Promise<unknown>) => void;
  write: (lines: PluginLogInput[]) => Promise<void>;
  now?: number;
  repeatMs?: number;
}): void {
  const now = input.now ?? Date.now();
  const repeatMs = input.repeatMs ?? PLUGIN_NOTICE_REPEAT_MS;
  const keyOf = (line: PluginLogInput) => `${readWorkerVersion(input.env)}\n${input.pluginId}\n${line.source}\n${line.message}`;
  const lines = input.lines.map((line) => ({ ...line, message: line.message.slice(0, 500) })).filter((line) => {
    const key = keyOf(line);
    const last = recentNotices.get(key);
    if (last !== undefined && now - last < repeatMs) return false;
    if (recentNotices.size >= PLUGIN_NOTICES_REMEMBERED) recentNotices.clear();
    recentNotices.set(key, now);
    return true;
  });
  if (lines.length === 0) return;
  input.waitUntil((async () => {
    const fresh: PluginLogInput[] = [];
    for (const line of lines) if (!(await hasRecentPluginLogLine(input.db, input.pluginId, line, now - repeatMs))) fresh.push(line);
    if (fresh.length > 0) await input.write(fresh);
  })().catch(() => {
    for (const line of lines) recentNotices.delete(keyOf(line));
    console.warn(`[plugins] ${input.pluginId} notice write failed`);
  }));
}

/** What a provider operation or a staff-invoked route is run as. */
type BridgeMode = Pick<PluginBridgeProps, "provider" | "operator" | "step">;

/** A `ProviderError` an operation raised, as it crossed the loader (message already masked). */
interface RunProviderError {
  category: ProviderErrorCategory;
  uncertain: boolean;
  code: string | null;
  text: AppText;
}

type RunOutcome =
  | { ok: true; value: unknown; error: null }
  | { ok: false; value: null; error: string; failure: PluginInvocationFailure; provider?: RunProviderError };

function failed<T>(outcome: Extract<RunOutcome, { ok: false }>): PluginInvocationOutcome<T> {
  return { ok: false, value: null, error: outcome.error, failure: outcome.failure };
}

/** The answer's sentence for staff (a courier lookup's or cancellation's `message`, a refund probe's `error`) in the reader's language. */
function answerFor(answer: unknown, language: string | null): unknown {
  if (!isRecord(answer)) return answer;
  const read = { ...answer };
  for (const key of ["message", "error"]) if (isRecord(read[key])) read[key] = appTextIn(read[key] as AppText, language);
  return read;
}

/** A failed provider run as the port's error (see `invokeProvider`), its message in the reader's language. */
function providerFailure(outcome: Extract<RunOutcome, { ok: false }>, providerName: string, language: string | null): ProviderError {
  const failure = providerFailureOf(outcome, providerName);
  failure.message = appTextIn(failure.text, language);
  return failure;
}

function providerFailureOf(outcome: Extract<RunOutcome, { ok: false }>, providerName: string): ProviderError {
  if (outcome.provider) {
    return new ProviderError(outcome.provider.category, mapAppText(outcome.provider.text, (words) => words.slice(0, 300)), {
      uncertain: outcome.provider.uncertain,
      ...(outcome.provider.code ? { code: outcome.provider.code } : {}),
    });
  }
  switch (outcome.failure) {
    case "timeout":
      return new ProviderError("retryable", { en: `${providerName} did not answer in time.`, bn: `${providerName} সময়মতো উত্তর দেয়নি।` }, { uncertain: true, code: "provider_timeout" });
    case "outdated":
      return new ProviderError("retryable", { en: `${providerName} was just updated; try again.`, bn: `${providerName} এইমাত্র হালনাগাদ হয়েছে; আবার চেষ্টা করুন।` }, { code: "provider_updated" });
    case "limited":
      return new ProviderError("retryable", { en: `${providerName} is busy; try again shortly.`, bn: `${providerName} এখন ব্যস্ত; একটু পরে আবার চেষ্টা করুন।` }, { code: "provider_limited" });
    case "inactive":
    case "unavailable":
    case "load_failed":
    case "settings_unreadable":
    case "migration_failed":
      return new ProviderError("misconfigured", outcome.error.slice(0, 300), { code: `provider_${outcome.failure}` });
    default:
      // A throw that was not a ProviderError: the provider may have acted before it.
      return new ProviderError("retryable", { en: `${providerName} could not complete the operation.`, bn: `${providerName} কাজটি শেষ করতে পারেনি।` }, { uncertain: true, code: "provider_error" });
  }
}

/**
 * How long a run is held past its wall limit: the longest outside call it may have begun just before
 * (`timeoutMs` up to MAX_IN_REQUEST_TIMEOUT_MS), and 5 s to keep what that answered. (Behind an HTTP
 * request, Cloudflare itself ends the run 30 s after the response.) A queue batch and a scheduled tick are
 * over only when all they hold is, so a run that never ends must not hold them for good.
 */
const HELD_PAST_LIMIT_MS = MAX_IN_REQUEST_TIMEOUT_MS + 5_000;

/** Settles with the run, however it ends, and at the latest after `mostMs`. */
function untilOver(running: Promise<unknown>, mostMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, mostMs);
    const over = () => {
      clearTimeout(timer);
      resolve();
    };
    running.then(over, over);
  });
}

/**
 * The limit a sandboxed run ran out of, from the isolate's error (Workers
 * reports CPU and subrequest exhaustion as thrown errors); null otherwise.
 */
export function isolateLimitOf(thrown: unknown): "cpu" | "subrequests" | null {
  const message = thrown instanceof Error ? thrown.message : typeof thrown === "string" ? thrown : "";
  if (/exceeded\s+(?:its\s+)?cpu|cpu\s+time\s+limit|cpu limit/i.test(message)) return "cpu";
  if (/too many subrequests|subrequest limit/i.test(message)) return "subrequests";
  return null;
}

/** Whether the app may run once more this minute. A guard against loops: without the binding, or when it fails, runs are not limited. */
export async function pluginWithinInvocationRate(env: Env, pluginId: string, perMinute: number): Promise<boolean> {
  try {
    return await isWithinRateLimit(env, "RL_STANDARD", "plugin-run", pluginId, perMinute);
  } catch {
    return true;
  }
}

/** Tells the staff an app stopped itself after repeated limit breaches (best effort). */
async function noticeStoppedPlugin(db: Database, env: Env, installation: PluginInstallation): Promise<void> {
  try {
    const { resolveDashboardLink, sendAdminPushNotice } = await import("@scalius/core/modules/notifications");
    await sendAdminPushNotice(db, env, {
      title: `${installation.manifest.name} was stopped`,
      body: "It went over its limits again and again. Check its log, then start it again.",
      link: resolveDashboardLink(env, `/admin/apps/${installation.pluginId}`),
      data: { pluginId: installation.pluginId, notificationType: "plugin_stopped" },
    });
  } catch {
    console.warn(`[plugins] ${installation.pluginId} stop notice failed`);
  }
}

class PluginTimeoutError extends Error {
  constructor(readonly wallMs: number) {
    super(`Plugin exceeded ${wallMs} ms`);
    this.name = "PluginTimeoutError";
  }
}

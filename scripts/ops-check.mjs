#!/usr/bin/env node

import { execFile as execFileCallback } from "child_process";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { promisify } from "util";
import { resolvePnpmExecutable } from "./dev-local-utils.mjs";
import { checkPrivateMediaRefused } from "./private-media-check.mjs";
import {
  ANONYMOUS_READ_UNCHECKED,
  READINESS_TOKEN_REFUSED,
  readinessChecksOf,
  readinessHeaders,
  readinessOperatorToken,
  readinessSummary,
} from "./readiness-operator.mjs";

const execFileAsync = promisify(execFileCallback);
const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultRootDir = resolve(__dirname, "..");
const defaultApiDir = "apps/api";
const defaultApiConfigPath = resolve(defaultRootDir, defaultApiDir, "wrangler.jsonc");

const DEFAULT_READYZ_SAMPLES = 4;
const DEFAULT_TIMEOUT_MS = 10_000;
const READYZ_SAMPLE_DELAY_MS = 1_000;
const MAX_BODY_PREVIEW_LENGTH = 240;
const EXPECTED_API_CRON = "* * * * *";

const booleanOptions = new Set(["help", "json", "skip-wrangler"]);
const stringOptions = new Set(["api-base-url", "samples", "timeout-ms"]);
const knownOptions = new Set([...booleanOptions, ...stringOptions]);

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function stripJsonComments(raw) {
  return raw.replace(/(?<!https?:)\/\/[^\n]*/g, "");
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function parsePositiveInteger(value, optionName) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Option --${optionName} must be a positive integer.`);
  }
  return number;
}

function parseRawOptions(rawArgs) {
  const options = {};

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === "-h") {
      options.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`Unknown positional argument: ${arg}`);
    }

    const withoutPrefix = arg.slice(2);
    const equalsIndex = withoutPrefix.indexOf("=");
    const name = equalsIndex >= 0 ? withoutPrefix.slice(0, equalsIndex) : withoutPrefix;
    if (!knownOptions.has(name)) {
      throw new Error(`Unknown option --${name}.`);
    }

    if (booleanOptions.has(name)) {
      if (equalsIndex >= 0) {
        throw new Error(`Option --${name} does not take a value.`);
      }
      options[name] = true;
      continue;
    }

    const value = equalsIndex >= 0 ? withoutPrefix.slice(equalsIndex + 1) : rawArgs[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Option --${name} requires a value.`);
    }
    options[name] = value;
    if (equalsIndex < 0) index += 1;
  }

  return options;
}

export function normalizeApiBaseUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`API base URL must use http or https: ${value}`);
  }
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.toString().replace(/\/$/, "");
}

/**
 * The store to check: its flag, else its variable. There is no address to fall
 * back on: these checks send tokens, and a guess would send them to another
 * store.
 */
export function storeAddress(flagValue, flag, variable, env = process.env) {
  const address = flagValue || env[variable]?.trim();
  if (!address) throw new Error(`Say which store to check: ${flag} <origin>, or ${variable} in the shell. Nothing was sent.`);
  return address;
}

export function parseOpsCheckArgs(rawArgs, { env = process.env } = {}) {
  const rawOptions = parseRawOptions(rawArgs);
  if (rawOptions.help) return { help: true };

  const samples = rawOptions.samples === undefined
    ? DEFAULT_READYZ_SAMPLES
    : parsePositiveInteger(rawOptions.samples, "samples");
  const timeoutMs = rawOptions["timeout-ms"] === undefined
    ? DEFAULT_TIMEOUT_MS
    : parsePositiveInteger(rawOptions["timeout-ms"], "timeout-ms");
  const skipWrangler = rawOptions["skip-wrangler"] === true;

  return {
    help: false,
    json: rawOptions.json === true,
    apiBaseUrl: normalizeApiBaseUrl(storeAddress(rawOptions["api-base-url"], "--api-base-url", "SCALIUS_API_URL", env)),
    samples,
    timeoutMs,
    skipWrangler,
  };
}

export function buildApiV1Url(apiBaseUrl, path) {
  const url = new URL(apiBaseUrl);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const basePath = url.pathname.replace(/\/+$/, "");
  const apiPrefix = basePath.endsWith("/api/v1") ? basePath : `${basePath}/api/v1`;
  url.pathname = `${apiPrefix}${normalizedPath}`.replace(/\/{2,}/g, "/");
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function readApiWranglerConfig(configPath = defaultApiConfigPath) {
  return JSON.parse(stripJsonComments(readFileSync(configPath, "utf8")));
}

export function evaluateMonitoringConfig(config) {
  const errors = [];
  const workerName = typeof config?.name === "string" ? config.name.trim() : "";
  const crons = Array.isArray(config?.triggers?.crons)
    ? config.triggers.crons.filter((cron) => typeof cron === "string")
    : [];
  const observabilityEnabled = config?.observability?.enabled === true;
  const requiredCronPresent = crons.includes(EXPECTED_API_CRON);

  if (!workerName) {
    errors.push("apps/api/wrangler.jsonc must declare the API Worker name.");
  }
  if (!observabilityEnabled) {
    errors.push("apps/api/wrangler.jsonc must keep observability.enabled true for Worker logs/alerts.");
  }
  if (!requiredCronPresent) {
    errors.push(`apps/api/wrangler.jsonc must keep the scheduled maintenance cron ${EXPECTED_API_CRON}.`);
  }

  return {
    ok: errors.length === 0,
    errors,
    workerName,
    workerActor: workerName ? `worker:${workerName}` : null,
    observabilityEnabled,
    requiredCron: EXPECTED_API_CRON,
    requiredCronPresent,
    crons,
  };
}

function createRequestId() {
  const timestamp = new Date().toISOString().replace(/[-:.]/g, "").replace("T", "t").replace("Z", "z");
  return `ops-check-${timestamp}-${randomUUID().slice(0, 8)}`;
}

function buildRequestHeaders(requestId) {
  return {
    Accept: "application/json",
    "Cache-Control": "no-cache",
    "X-Request-Id": requestId,
  };
}

async function fetchText(url, {
  fetchImpl,
  requestId,
  timeoutMs,
  headers = {},
}) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { ...buildRequestHeaders(requestId), ...headers },
      signal: controller.signal,
    });
    const body = await response.text();
    return {
      statusCode: response.status,
      ok: response.ok,
      body,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function parseJsonBody(body, label) {
  try {
    return body ? JSON.parse(body) : null;
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${errorMessage(error)}`);
  }
}

function requireOkResponse(response, label) {
  if (!response.ok) {
    const preview = response.body.slice(0, MAX_BODY_PREVIEW_LENGTH);
    throw new Error(`${label} returned HTTP ${response.statusCode}: ${preview}`);
  }
}

export const getReadinessCheckSummary = readinessSummary;

/** Ready: 200, `ready`, and in the operator's read every check ok. */
export function isReadyzPayloadReady(statusCode, payload) {
  if (statusCode !== 200 || payload?.success !== true || payload?.status !== "ready") {
    return false;
  }
  const checks = readinessChecksOf(payload);
  return !checks || Object.values(checks).every((check) => check?.status === "ok");
}

/** The D1 database's storage state against the store's cap, as the operator's /readyz read reports it (null otherwise). */
export function readinessStorage(payload) {
  const state = readinessChecksOf(payload)?.d1?.storage?.state;
  return typeof state === "string" ? { state } : null;
}

/** A warning from 70% of the cap (warning) and 90% (critical): D1 refuses writes, orders included, at the cap. */
export function storageWarning(storage) {
  if (!storage || storage.state === "ok") return null;
  return `D1 database storage ${storage.state}: ${storage.state === "critical" ? "90%" : "70%"} or more of the store's cap (Home shows the size). `
    + "D1 refuses writes, orders included, at the cap: export or prune data, or move to standard capacity or another provider.";
}

/** Whether a PostgreSQL store compiles its queries, as the operator's /readyz read reports it (null otherwise). */
export function readinessJit(payload) {
  const jit = readinessChecksOf(payload)?.postgres?.jit;
  return jit === "on" || jit === "off" ? jit : null;
}

/** The store is ready with it on, only slow: a server's own default, or a restored copy, turns it on again. */
export function jitWarning(jit) {
  if (jit !== "on") return null;
  return "PostgreSQL compiles this store's queries (jit is on): a product search or a filtered category takes seconds instead of a tenth of one. "
    + "As the database's owner run ALTER DATABASE <name> SET jit = off, then let the pool open new connections.";
}

/** Whether an open transaction holds back the lists apps follow, as the operator's /readyz read reports it (null otherwise). */
export function readinessOpenWrites(payload) {
  const waits = readinessChecksOf(payload)?.postgres?.openWrites;
  return ["no", "hidden", "too_long"].includes(waits) ? waits : null;
}

/** The store works; what its apps read by `updatedSince` is ten minutes behind, and nobody would see why. */
export function openWritesWarning(waits) {
  if (waits === null || waits === "no") return null;
  return (waits === "too_long" ? "A transaction has been open on the store's PostgreSQL database for more than ten minutes" : "Another role writes to the store's PostgreSQL database and hides since when")
    + ": every list its apps follow is ten minutes behind, and a change the transaction still makes may be missed by them. "
    + "Find it in pg_stat_activity (by xact_start) and end it with pg_terminate_backend(pid).";
}

export function evaluateReadinessSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("At least one readiness sample is required.");
  }

  const sampleCount = samples.length;
  const readyCount = samples.filter((sample) => sample.ready).length;
  const finalSample = samples.at(-1);
  const requiredReadyCount = Math.min(2, sampleCount);
  const ok = finalSample?.ready === true && readyCount >= requiredReadyCount;
  const message = ok
    ? `API /readyz ${readyCount === sampleCount ? "ready" : "recovered"} (${readyCount}/${sampleCount} ready).`
    : `API /readyz remained degraded: ${readyCount}/${sampleCount} ready; final=${finalSample?.statusCode ?? "none"} (${finalSample?.summary ?? "missing sample"}).`;

  return {
    ok,
    readyCount,
    sampleCount,
    requiredReadyCount,
    finalReady: finalSample?.ready === true,
    transientRecovery: ok && readyCount < sampleCount,
    message,
  };
}

async function fetchReadinessSample(apiBaseUrl, {
  fetchImpl,
  requestId,
  timeoutMs,
  operatorToken,
}) {
  const url = buildApiV1Url(apiBaseUrl, "/readyz");

  try {
    const response = await fetchText(url, { fetchImpl, requestId, timeoutMs, headers: readinessHeaders(operatorToken) });
    let payload = null;
    try {
      payload = response.body ? JSON.parse(response.body) : null;
    } catch {
      payload = null;
    }

    return {
      ready: isReadyzPayloadReady(response.statusCode, payload),
      statusCode: response.statusCode,
      durationMs: response.durationMs,
      summary: getReadinessCheckSummary(payload, response.statusCode),
      storage: readinessStorage(payload),
      jit: readinessJit(payload),
      openWrites: readinessOpenWrites(payload),
      detailed: readinessChecksOf(payload) !== null,
    };
  } catch (error) {
    return {
      ready: false,
      statusCode: 0,
      durationMs: 0,
      summary: errorMessage(error),
    };
  }
}

async function runReadinessSamples(options, {
  fetchImpl,
  requestId,
  sleepImpl,
  logger,
  operatorToken,
}) {
  const samples = [];
  const readyzUrl = buildApiV1Url(options.apiBaseUrl, "/readyz");
  logger?.log(`▶ API /readyz (${options.samples} samples)`);
  logger?.log(`  GET ${readyzUrl}`);

  for (let index = 0; index < options.samples; index += 1) {
    const sample = await fetchReadinessSample(options.apiBaseUrl, {
      fetchImpl,
      requestId,
      timeoutMs: options.timeoutMs,
      operatorToken,
    });
    samples.push(sample);

    const prefix = sample.ready ? "✓" : "⚠";
    logger?.log(
      `${prefix} /readyz sample ${index + 1}/${options.samples}: ` +
      `${sample.statusCode || "error"} in ${sample.durationMs}ms (${sample.summary})`,
    );

    if (index < options.samples - 1 && READYZ_SAMPLE_DELAY_MS > 0) {
      await sleepImpl(READYZ_SAMPLE_DELAY_MS);
    }
  }

  const evaluation = evaluateReadinessSamples(samples);
  if (!evaluation.ok) {
    // A refused token is a wrong shell, not a degraded store: say so first.
    throw new Error(samples.at(-1)?.statusCode === 401 ? `API /readyz: ${READINESS_TOKEN_REFUSED}.` : evaluation.message);
  }

  if (evaluation.transientRecovery) {
    logger?.warn(`⚠ ${evaluation.message}`);
  } else {
    logger?.log(`✓ ${evaluation.message}`);
  }

  const storage = samples.at(-1)?.storage ?? null;
  const warning = storageWarning(storage);
  const slow = jitWarning(samples.at(-1)?.jit ?? null);
  const behind = openWritesWarning(samples.at(-1)?.openWrites ?? null);
  for (const said of [warning, slow, behind]) if (said) logger?.warn(`⚠ ${said}`);
  const anonymous = samples.at(-1)?.detailed === false;
  if (anonymous) {
    logger?.log(
      `  /readyz answered anonymously, so these were not checked: ${ANONYMOUS_READ_UNCHECKED.join("; ")}. `
      + "Export SCALIUS_SECRET in this shell for the operator's read.",
    );
  }

  return {
    status: evaluation.transientRecovery || warning || slow || behind ? "warning" : "passed",
    read: anonymous ? "anonymous" : "operator",
    unchecked: anonymous ? [...ANONYMOUS_READ_UNCHECKED] : [],
    storage,
    storageWarning: warning,
    jitWarning: slow,
    openWritesWarning: behind,
    readyCount: evaluation.readyCount,
    sampleCount: evaluation.sampleCount,
    requiredReadyCount: evaluation.requiredReadyCount,
    transientRecovery: evaluation.transientRecovery,
    samples,
  };
}

async function checkHealth(options, {
  fetchImpl,
  requestId,
  logger,
}) {
  const url = buildApiV1Url(options.apiBaseUrl, "/health");
  const response = await fetchText(url, {
    fetchImpl,
    requestId,
    timeoutMs: options.timeoutMs,
  });
  requireOkResponse(response, "API /health");
  logger?.log(`✓ API /health ${response.statusCode} in ${response.durationMs}ms`);

  return {
    url,
    statusCode: response.statusCode,
    durationMs: response.durationMs,
  };
}

export function getOpenApiPathCount(payload) {
  if (!payload || typeof payload !== "object" || !payload.paths || typeof payload.paths !== "object") {
    throw new Error("API /openapi.json returned JSON without an object paths map.");
  }
  return Object.keys(payload.paths).length;
}

const REQUIRED_OPENAPI_PATHS = [
  "/api/v1/admin/analytics/health",
];

export function getMissingRequiredOpenApiPaths(payload) {
  if (!payload || typeof payload !== "object" || !payload.paths || typeof payload.paths !== "object") {
    throw new Error("API /openapi.json returned JSON without an object paths map.");
  }
  return REQUIRED_OPENAPI_PATHS.filter((path) => !Object.prototype.hasOwnProperty.call(payload.paths, path));
}

async function checkOpenApi(options, {
  fetchImpl,
  requestId,
  logger,
}) {
  const url = buildApiV1Url(options.apiBaseUrl, "/openapi.json");
  const response = await fetchText(url, {
    fetchImpl,
    requestId,
    timeoutMs: options.timeoutMs,
  });
  requireOkResponse(response, "API /openapi.json");
  const payload = parseJsonBody(response.body, "API /openapi.json");
  const pathCount = getOpenApiPathCount(payload);
  const missingRequiredPaths = getMissingRequiredOpenApiPaths(payload);
  if (missingRequiredPaths.length > 0) {
    throw new Error(`API /openapi.json missing required paths: ${missingRequiredPaths.join(", ")}`);
  }
  logger?.log(`✓ API /openapi.json ${response.statusCode} (${pathCount} paths)`);

  return {
    url,
    statusCode: response.statusCode,
    durationMs: response.durationMs,
    pathCount,
    requiredPaths: REQUIRED_OPENAPI_PATHS,
  };
}

function checkMonitoringConfig(apiConfig, {
  logger,
}) {
  const evaluation = evaluateMonitoringConfig(apiConfig);
  if (!evaluation.ok) {
    throw new Error(`Monitoring config contract failed: ${evaluation.errors.join("; ")}`);
  }

  logger?.log(
    `✓ Monitoring config: observability enabled, ${evaluation.crons.length} cron(s).`,
  );

  return {
    workerName: evaluation.workerName,
    workerActor: evaluation.workerActor,
    observabilityEnabled: evaluation.observabilityEnabled,
    requiredCron: evaluation.requiredCron,
    requiredCronPresent: evaluation.requiredCronPresent,
    crons: evaluation.crons,
  };
}

export function buildWranglerDeploymentsCommand({
  pnpmExecutable = "pnpm",
  rootDir = defaultRootDir,
} = {}) {
  return {
    command: pnpmExecutable,
    args: ["--dir", defaultApiDir, "exec", "wrangler", "deployments", "list", "--json"],
    cwd: rootDir,
    display: "pnpm --dir apps/api exec wrangler deployments list --json",
  };
}

function withWranglerEnv(env = process.env) {
  const nodeOptions = env.NODE_OPTIONS || "";
  const warningFlag = "--no-warnings=DEP0040";
  return {
    ...env,
    NODE_OPTIONS: nodeOptions.includes(warningFlag)
      ? nodeOptions
      : `${nodeOptions} ${warningFlag}`.trim(),
  };
}

async function execText(commandSpec, {
  execFileImpl,
  timeoutMs,
}) {
  const result = await execFileImpl(commandSpec.command, commandSpec.args, {
    cwd: commandSpec.cwd,
    encoding: "utf8",
    env: withWranglerEnv(),
    maxBuffer: 4 * 1024 * 1024,
    timeout: timeoutMs,
  });

  if (typeof result === "string") return result;
  return result?.stdout ?? "";
}

function formatWranglerFailure(label, commandDisplay, error) {
  const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
  const stdout = typeof error?.stdout === "string" ? error.stdout.trim() : "";
  const detail = (stderr || stdout || errorMessage(error)).slice(0, MAX_BODY_PREVIEW_LENGTH);
  return (
    `${label} failed while running \`${commandDisplay}\`. ` +
    "Confirm Cloudflare auth with `pnpm --dir apps/api exec wrangler whoami`, " +
    "or pass `--skip-wrangler` for an HTTP-only smoke. " +
    detail
  );
}

function normalizeDeploymentsPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.deployments)) return payload.deployments;
  return [];
}

export function getLatestDeployment(deploymentsPayload) {
  const deployments = normalizeDeploymentsPayload(deploymentsPayload);
  if (deployments.length === 0) return null;

  return deployments.reduce((latest, deployment) => {
    if (!latest) return deployment;
    const latestTime = new Date(latest.created_on ?? latest.createdAt ?? 0).getTime();
    const candidateTime = new Date(deployment.created_on ?? deployment.createdAt ?? 0).getTime();
    return candidateTime > latestTime ? deployment : latest;
  }, null);
}

export function evaluateLatestDeployment(deploymentsPayload) {
  const latest = getLatestDeployment(deploymentsPayload);
  const versions = Array.isArray(latest?.versions) ? latest.versions : [];
  const fullyServedVersions = versions.filter((version) => Number(version.percentage) === 100);
  const deployedVersion = fullyServedVersions[0];
  const versionId = deployedVersion?.version_id ?? deployedVersion?.id ?? null;

  return {
    ok: Boolean(latest && fullyServedVersions.length === 1 && versionId),
    latestCreatedOn: latest?.created_on ?? latest?.createdAt ?? null,
    versionId,
    versionCount: versions.length,
    fullyServedVersionCount: fullyServedVersions.length,
  };
}

async function checkDeployment(options, {
  execFileImpl,
  pnpmExecutable,
  rootDir,
  logger,
}) {
  const commandSpec = buildWranglerDeploymentsCommand({ pnpmExecutable, rootDir });
  let stdout;
  try {
    stdout = await execText(commandSpec, {
      execFileImpl,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    throw new Error(formatWranglerFailure("Wrangler deployment proof", commandSpec.display, error));
  }

  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Wrangler deployment proof returned invalid JSON from \`${commandSpec.display}\`: ${errorMessage(error)}`);
  }

  const proof = evaluateLatestDeployment(payload);
  if (!proof.ok) {
    throw new Error(
      "Latest API Worker deployment does not prove exactly one 100% version " +
      `(latest=${proof.latestCreatedOn ?? "none"}, 100% versions=${proof.fullyServedVersionCount}).`,
    );
  }

  logger?.log(`✓ Latest API Worker deployment ${proof.versionId} at 100% (${proof.latestCreatedOn ?? "created_on unknown"})`);

  return {
    command: commandSpec.display,
    latestCreatedOn: proof.latestCreatedOn,
    versionId: proof.versionId,
    versionCount: proof.versionCount,
    fullyServedVersionCount: proof.fullyServedVersionCount,
  };
}

function createCheckError(message, result) {
  const error = new Error(message);
  error.result = result;
  return error;
}

async function runStep(result, name, fn) {
  try {
    const stepResult = await fn();
    const { status = "passed", ...rest } = stepResult ?? {};
    result.checks[name] = { status, ...rest };
    return result.checks[name];
  } catch (error) {
    const message = errorMessage(error);
    result.checks[name] = { status: "failed", error: message };
    throw createCheckError(message, result);
  }
}

export async function runOpsCheck(options, {
  apiConfig = {},
  fetchImpl = fetch,
  execFileImpl = execFileAsync,
  sleepImpl = sleep,
  logger = console,
  pnpmExecutable = resolvePnpmExecutable(),
  rootDir = defaultRootDir,
  requestId = createRequestId(),
  operatorToken = null,
} = {}) {
  const result = {
    status: "running",
    apiBaseUrl: options.apiBaseUrl,
    requestId,
    checks: {},
    warnings: [],
    requiredActions: [],
  };

  logger?.log("▶ Production ops check");
  logger?.log(`  API base: ${options.apiBaseUrl}`);
  logger?.log(`  Request ID: ${requestId}`);

  await runStep(result, "health", () =>
    checkHealth(options, { fetchImpl, requestId, logger }));

  const readiness = await runStep(result, "readyz", () =>
    runReadinessSamples(options, { fetchImpl, requestId, sleepImpl, logger, operatorToken }));
  if (readiness.transientRecovery) {
    result.warnings.push("API /readyz recovered after transient degraded samples.");
  }
  if (readiness.storageWarning) result.warnings.push(readiness.storageWarning);
  if (readiness.jitWarning) result.warnings.push(readiness.jitWarning);
  if (readiness.openWritesWarning) result.warnings.push(readiness.openWritesWarning);

  await runStep(result, "openapi", () =>
    checkOpenApi(options, { fetchImpl, requestId, logger }));

  await runStep(result, "monitoringConfig", () =>
    checkMonitoringConfig(apiConfig, { logger }));

  if (options.skipWrangler) {
    result.checks.deployment = {
      status: "skipped",
      reason: "Skipped by --skip-wrangler.",
    };
    logger?.warn("⚠ Skipped Wrangler deployment proof (--skip-wrangler).");
  } else {
    await runStep(result, "deployment", () =>
      checkDeployment(options, { execFileImpl, pnpmExecutable, rootDir, logger }));
  }

  const media = await runStep(result, "privateMedia", () => checkPrivateMediaRefused(
    buildApiV1Url(options.apiBaseUrl, "/platform"),
    { fetchImpl, timeoutMs: options.timeoutMs, headers: { "X-Request-Id": requestId } },
  ));
  logger?.log(media.status === "skipped" ? `  Private files not checked: ${media.reason}` : "✓ The media address refuses private files (403)");

  result.status = "passed";
  logger?.log("✓ Production ops check passed.");
  return result;
}

function printUsage() {
  console.log(`Usage: pnpm ops:check [options]

Read-only production ops smoke checks.

Options:
  --api-base-url <url>  The store's API (or SCALIUS_API_URL); required
  --samples <count>     /readyz sample count (default ${DEFAULT_READYZ_SAMPLES})
  --timeout-ms <ms>     Per-request/per-command timeout (default ${DEFAULT_TIMEOUT_MS})
  --skip-wrangler       Skip Cloudflare Wrangler deployment proof
  --json                Emit JSON
  -h, --help            Show this help
`);
}

export async function main(rawArgs = process.argv.slice(2), {
  configPath = defaultApiConfigPath,
  stdout = console.log,
  stderr = console.error,
  fetchImpl = fetch,
  execFileImpl = execFileAsync,
  sleepImpl = sleep,
  pnpmExecutable = resolvePnpmExecutable(),
  rootDir = defaultRootDir,
} = {}) {
  const wantsJson = rawArgs.includes("--json");
  let options;

  try {
    const rawOptions = parseRawOptions(rawArgs);
    if (rawOptions.help) {
      printUsage();
      return 0;
    }

    // apps/api/wrangler.jsonc carries no vars: it is read only for the Worker
    // name, cron and observability expectations. The API
    // origin comes from --api-base-url or this repository's demo default.
    const apiConfig = readApiWranglerConfig(configPath);
    options = parseOpsCheckArgs(rawArgs);

    const result = await runOpsCheck(options, {
      apiConfig,
      fetchImpl,
      execFileImpl,
      sleepImpl,
      pnpmExecutable,
      rootDir,
      logger: options.json ? null : console,
      operatorToken: await readinessOperatorToken(),
    });

    if (options.json) {
      stdout(JSON.stringify(result, null, 2));
    }
    return 0;
  } catch (error) {
    const message = errorMessage(error);
    const result = error?.result
      ? { ...error.result, status: "failed", error: message }
      : { status: "failed", error: message };

    if (wantsJson || options?.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      stderr(`✗ ${message}`);
    }
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}

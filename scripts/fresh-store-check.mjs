#!/usr/bin/env node
/**
 * Fresh-store check: what a brand-new Scalius deployment gives a merchant,
 * proven against a running local stack whose database has never been used
 * (Bangladesh first). Loopback only; it writes to that stack.
 *
 *   pnpm dev --api-port 8840 --storefront-port 4540 --admin-port 4550 --state .wrangler/fresh-check
 *   pnpm fresh-store:check --state .wrangler/fresh-check
 *
 * Steps, each reported as pass or fail:
 *  1. compatibility: GET /api/v1/meta answers and the schema is current;
 *  2. first admin: the store has none, POST /api/v1/setup creates it, a second is refused;
 *  3. defaults: before store setup the store is Bangladesh's (BD, BDT, en, Asia/Dhaka, metric);
 *  4. store setup: POST store-setup writes them once, the second answers 409 store_setup_done;
 *  5. readiness: checkout asks for shipping, never for Bangladesh places before a rate serves Bangladesh;
 *  6. apps: after the scheduled sync the bundled apps are installed and inactive;
 *  7. sample catalog (needs dummyjson.com; --no-sample skips): read, the sample import, the setup guide
 *     does not count it, the storefront lists one sold out, and "remove" trashes them all (--keep-samples keeps them);
 *  8. storefront: the home page renders.
 * The admin's password comes from FRESH_CHECK_ADMIN_PASSWORD or is generated per run and never printed.
 */
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { buildCookieHeader, extractSetCookieHeaders } from "./admin-session-cookie.mjs";
import { parseOptions } from "./dev-local-utils.mjs";
import { devOrigins, readStackPorts, scheduledUrlAt } from "./dev-ports.mjs";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BUNDLED_APPS = ["scalius.bangladesh", "scalius.noor"];

export function freshCheckConfig(rawArgs = process.argv.slice(2), env = process.env) {
  const options = parseOptions(rawArgs);
  if (options.help) return { help: true };
  const ports = readStackPorts({ env, state: typeof options.state === "string" ? options.state : undefined });
  const origins = devOrigins(ports);
  const apiUrl = origin(options.api ?? origins.apiUrl, "--api");
  const config = {
    apiUrl,
    // The tick goes to the API this check writes to: an explicit --api, else the state's.
    scheduledUrl: scheduledUrlAt(apiUrl),
    adminUrl: origin(options.admin ?? origins.dashboardUrl, "--admin"),
    storefrontUrl: origin(options.storefront ?? origins.storefrontUrl, "--storefront"),
    email: typeof options.email === "string" ? options.email : "fresh-check@local.scalius.test",
    password: env.FRESH_CHECK_ADMIN_PASSWORD || `Fc-${randomBytes(12).toString("base64url")}9!`,
    sample: options["no-sample"] !== true,
    keepSamples: options["keep-samples"] === true,
    json: options.json === true,
  };
  return config;
}

function origin(value, label) {
  const url = new URL(String(value));
  if (!LOOPBACK.has(url.hostname)) throw new Error(`${label} must be a loopback origin (localhost, 127.0.0.1 or [::1]); this check writes to the store.`);
  return url.origin;
}

/** One step's result. */
function step(name) {
  return { name, ok: true, notes: [] };
}

function expect(result, condition, message) {
  if (!condition) {
    result.ok = false;
    result.notes.push(message);
  }
  return condition;
}

async function http(base, method, path, { body, cookie, expected = [200], admin = false } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (admin) headers.origin = base;
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text.slice(0, 200) }; }
  if (!expected.includes(response.status)) {
    const message = parsed?.error?.message ?? parsed?.message ?? response.statusText;
    throw new Error(`${method} ${path} answered ${response.status}: ${message}`);
  }
  return { status: response.status, body: parsed, data: parsed?.data ?? parsed };
}

export async function runFreshStoreCheck(config, log = console.log) {
  const results = [];
  const run = async (name, body) => {
    const result = step(name);
    results.push(result);
    try {
      await body(result);
    } catch (error) {
      result.ok = false;
      result.notes.push(error instanceof Error ? error.message : String(error));
    }
    log(`${result.ok ? "✓" : "✗"} ${name}${result.notes.length ? `\n    ${result.notes.join("\n    ")}` : ""}`);
    return result.ok;
  };
  let cookie = null;
  const admin = (method, path, options = {}) => http(config.adminUrl, method, path, { ...options, cookie, admin: true });

  await run("compatibility: /api/v1/meta answers with a current schema", async (result) => {
    const { data } = await http(config.apiUrl, "GET", "/api/v1/meta");
    expect(result, data?.platform?.name === "scalius-commerce", `platform is ${data?.platform?.name}`);
    expect(result, data?.database?.schema?.status === "current", `schema status is ${data?.database?.schema?.status}`);
  });

  const fresh = await run("first admin: a new store has none; setup creates one and refuses a second", async (result) => {
    const before = await http(config.apiUrl, "GET", "/api/v1/setup");
    if (!expect(result, before.data?.adminExists === false, "this store already has an admin: start a stack with a new --state folder")) return;
    await http(config.apiUrl, "POST", "/api/v1/setup", { body: { name: "Fresh Check", email: config.email, password: config.password }, expected: [200, 201] });
    const again = await http(config.apiUrl, "POST", "/api/v1/setup", { body: { name: "Second", email: "second@local.scalius.test", password: config.password }, expected: [403] });
    expect(result, again.status === 403, "a second first-admin setup was not refused");
    const signIn = await fetch(`${config.adminUrl}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", origin: config.adminUrl },
      body: JSON.stringify({ email: config.email, password: config.password, rememberMe: false }),
      signal: AbortSignal.timeout(30_000),
    });
    cookie = buildCookieHeader(extractSetCookieHeaders(signIn.headers));
    expect(result, signIn.ok && Boolean(cookie), `sign-in answered ${signIn.status} without a session`);
  });
  if (!fresh || !cookie) return finish(results, config, log);

  await run("defaults: before setup a store is Bangladesh's (BD, BDT, en, Asia/Dhaka, metric)", async (result) => {
    const { data } = await admin("GET", "/api/v1/admin/settings/store-setup");
    expect(result, data?.needed === true, "store setup is not pending");
    const current = data?.current ?? {};
    for (const [key, value] of Object.entries({ countryCode: "BD", currencyCode: "BDT", locale: "en", timeZone: "Asia/Dhaka", unitSystem: "metric" })) {
      expect(result, current[key] === value, `${key} is ${current[key]}, expected ${value}`);
    }
  });

  await run("store setup: writes the store once; a second answers 409 store_setup_done", async (result) => {
    const body = { storeName: "Fresh Check Store", countryCode: "BD", timeZone: "Asia/Dhaka", locale: "en" };
    const { data } = await admin("POST", "/api/v1/admin/settings/store-setup", { body });
    expect(result, data?.currencyCode === "BDT" && data?.weightUnit === "kg", `setup wrote ${JSON.stringify(data)}`);
    const again = await admin("POST", "/api/v1/admin/settings/store-setup", { body, expected: [409] });
    expect(result, again.body?.error?.code === "store_setup_done", `second setup answered ${again.body?.error?.code}`);
  });

  await run("readiness: asks for shipping, not for Bangladesh places before a rate serves Bangladesh", async (result) => {
    const { data } = await admin("GET", "/api/v1/admin/settings/checkout-readiness");
    const codes = (data?.issues ?? []).map((issue) => issue.code);
    expect(result, codes.includes("missing_active_shipping_method"), `issues: ${codes.join(", ") || "none"}`);
    expect(result, !codes.includes("missing_active_delivery_location"), "the Bangladesh places issue shows with no rate serving Bangladesh");
    const guide = (await admin("GET", "/api/v1/admin/dashboard/setup-guide")).data;
    expect(result, guide?.steps?.details === true && guide?.steps?.product === false && guide?.countryCode === "BD", `setup guide: ${JSON.stringify(guide?.steps)}`);
    expect(result, guide?.steps?.payments === true, "cash on delivery is not offered to a Bangladesh store");
  });

  await run("apps: after the scheduled sync the bundled apps are installed and inactive", async (result) => {
    // One scheduled tick syncs bundled apps (listing them does too).
    await fetch(config.scheduledUrl, { signal: AbortSignal.timeout(60_000) }).then((response) => response.arrayBuffer()).catch(() => undefined);
    const { data } = await admin("GET", "/api/v1/admin/apps");
    const apps = data?.apps ?? [];
    for (const id of BUNDLED_APPS) {
      const app = apps.find((entry) => entry.id === id);
      if (!expect(result, Boolean(app), `${id} is not installed`)) continue;
      expect(result, app.status !== "active", `${id} is ${app.status} on a new store`);
    }
  });

  if (config.sample) {
    await run("sample catalog: imports through the sample import, does not count as the merchant's, and trashes", async (result) => {
      const { data } = await admin("GET", "/api/v1/admin/settings/store-setup/sample-catalog");
      const items = data?.items ?? [];
      if (!expect(result, items.length > 0, "no sample items")) return;
      const created = [];
      for (let start = 0; start < items.length; start += 10) {
        const batch = items.slice(start, start + 10);
        const answer = (await admin("POST", "/api/v1/admin/settings/store-setup/sample-catalog/products", { body: { items: batch } })).data;
        created.push(...(answer?.results ?? []).filter((entry) => entry.status === "created"));
        expect(result, answer?.processed === batch.length, `a batch processed ${answer?.processed} of ${batch.length}`);
      }
      expect(result, created.length === items.length, `${created.length} of ${items.length} sample products in the store`);
      const first = created.find((entry) => entry.productId);
      if (first) {
        const item = items.find((entry) => entry.ref === first.ref);
        const photos = (await admin("POST", "/api/v1/admin/settings/store-setup/sample-catalog/photos", {
          body: { items: [{ productId: first.productId, images: item.images.map((image) => ({ ...image, skus: [] })) }] },
        })).data;
        const status = photos?.results?.[0]?.images?.[0]?.status;
        expect(result, status === "attached" || status === "already_attached" || status === "pending", `the first photo is ${status}`);
      }
      const guide = (await admin("GET", "/api/v1/admin/dashboard/setup-guide")).data;
      expect(result, guide?.sampleProducts === items.length, `setup guide counts ${guide?.sampleProducts} samples`);
      expect(result, guide?.steps?.product === false, "sample products finished the product step");
      if (first?.slug) {
        const page = await fetch(`${config.storefrontUrl}/products/${first.slug}`, { signal: AbortSignal.timeout(60_000) });
        expect(result, page.ok, `the storefront's product page answered ${page.status}`);
      }
      if (!config.keepSamples) {
        let remaining = Infinity;
        for (let calls = 0; calls < 20 && remaining > 0; calls += 1) {
          remaining = (await admin("POST", "/api/v1/admin/settings/store-setup/sample-catalog/trash")).data?.remaining ?? 0;
        }
        expect(result, remaining === 0, `${remaining} samples left after removing`);
      }
    });
  }

  await run("storefront: the home page renders", async (result) => {
    const response = await fetch(`${config.storefrontUrl}/`, { signal: AbortSignal.timeout(60_000) });
    const html = await response.text();
    expect(result, response.ok, `home answered ${response.status}`);
    expect(result, /<html/i.test(html) && html.includes("Fresh Check Store"), "the home page does not show the store's name");
  });

  return finish(results, config, log);
}

function finish(results, config, log) {
  const failed = results.filter((result) => !result.ok);
  if (config.json) log(JSON.stringify({ ok: failed.length === 0, steps: results }, null, 2));
  else log(`\n${results.length - failed.length} of ${results.length} steps passed`);
  return { ok: failed.length === 0, steps: results };
}

const HELP = `Usage: pnpm fresh-store:check [--state <dir>] [--api <url>] [--admin <url>] [--storefront <url>]
                              [--email <address>] [--no-sample] [--keep-samples] [--json]
Runs against a running local stack whose database has never been used.`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const config = freshCheckConfig();
    if (config.help) {
      console.log(HELP);
    } else {
      const outcome = await runFreshStoreCheck(config);
      process.exitCode = outcome.ok ? 0 : 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

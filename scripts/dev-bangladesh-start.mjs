/**
 * A new local Bangladesh store's start, through the same admin operations the
 * dashboard's Bangladesh step uses after "Tell us about your store"
 * (apps/admin-v2/src/components/admin/onboarding/BangladeshPackStep.tsx), as
 * the store owner the local admin is:
 *
 *   1. activate the Bangladesh pack (it asks for no access);
 *   2. turn on its Bangladesh places feature (its consent: the place import),
 *      which starts the background load of the City, Thana and Area places;
 *   3. once a buyer can choose a City and Thana, add the starting delivery
 *      charges (Inside Dhaka, Outside Dhaka) with the shipping zone template,
 *      only on a store without zones.
 *
 * Cash on delivery is on in a new store, tax is off, and every other service
 * of the pack stays off until its keys are entered. There is no dev-only
 * write: a step that fails here fails the same way for a merchant. Every step
 * reads first and is skipped when already done, so running it again changes
 * nothing (`node scripts/dev-admin.mjs bangladesh`).
 */

import { buildCookieHeader, extractSetCookieHeaders } from "./admin-session-cookie.mjs";

export const BANGLADESH_PACK_ID = "scalius.bangladesh";
export const BANGLADESH_PLACES_FEATURE = "places";
const DELIVERY_LOCATIONS = "/api/v1/admin/settings/delivery-locations";
const SHIPPING_ZONES = "/api/v1/admin/settings/shipping-methods";

/**
 * @param {object} options
 * @param {string} options.apiBaseUrl  The local API origin.
 * @param {string} options.dashboardUrl  The origin the API trusts for staff sessions.
 * @param {string} options.email
 * @param {string} options.password
 * @param {string} [options.scheduledUrl]  The local scheduled handler: called while the places load, so the load's later steps run without a stack's minute tick.
 * @param {number} [options.timeoutMs]  How long to wait for the places.
 * @param {number} [options.pollMs]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<{ pack: "activated" | "active" | "absent", places: "enabled" | "on", charges: "added" | "kept" | "waiting", zones: string[] }>}
 */
export async function startBangladeshStore({
  apiBaseUrl,
  dashboardUrl,
  email,
  password,
  scheduledUrl,
  timeoutMs = 240_000,
  pollMs = 3_000,
  fetchImpl = fetch,
  log = (line) => console.log(line),
}) {
  const call = async (method, path, body, { expect = [200], cookie } = {}) => {
    const response = await fetchImpl(`${apiBaseUrl}${path}`, {
      method,
      headers: {
        accept: "application/json",
        origin: dashboardUrl,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!expect.includes(response.status)) {
      const message = parsed?.error?.message || parsed?.message || text.slice(0, 200) || response.statusText;
      throw new Error(`${method} ${path} failed (${response.status}): ${message}`);
    }
    return { status: response.status, data: parsed?.data ?? parsed, headers: response.headers };
  };

  const signIn = await call("POST", "/api/auth/sign-in/email", { email, password, rememberMe: false });
  if (signIn.data?.twoFactorRedirect) throw new Error("The local admin signs in with two-factor verification; run the Bangladesh step in the dashboard instead.");
  const cookie = buildCookieHeader(extractSetCookieHeaders(signIn.headers));
  if (!cookie) throw new Error("Signing in returned no session.");
  const admin = (method, path, body, expect) => call(method, path, body, { cookie, expect });

  // 1. The pack: activation approves no access (every service is a feature).
  const found = await admin("GET", `/api/v1/admin/apps/${BANGLADESH_PACK_ID}`, undefined, [200, 404]);
  if (found.status === 404) {
    log("  Bangladesh pack: not in this deployment (pnpm plugin add plugins/bangladesh); delivery stays to set up.");
    return { pack: "absent", places: "on", charges: "waiting", zones: [] };
  }
  let app = found.data.app;
  let pack = "active";
  if (app.status !== "active" || app.needsApproval) {
    app = (await admin("POST", `/api/v1/admin/apps/${BANGLADESH_PACK_ID}/activate`, { expectedRevision: app.revision, grantKey: app.grantKey })).data.app;
    pack = "activated";
  }
  log(`  Bangladesh pack: ${pack}`);

  // 2. Its places feature: the consent covers the place import only.
  const feature = app.features?.find((entry) => entry.id === BANGLADESH_PLACES_FEATURE);
  if (!feature) throw new Error("The Bangladesh pack has no places feature.");
  let places = "on";
  if (!feature.enabled) {
    await admin("POST", `/api/v1/admin/apps/${BANGLADESH_PACK_ID}/features/${BANGLADESH_PLACES_FEATURE}/enable`, {
      expectedRevision: app.revision,
      grantKey: feature.grantKey ?? "",
    });
    places = "enabled";
  }
  log(`  Bangladesh places: ${places === "enabled" ? "turned on, loading" : "on"}`);

  // 3. The starting delivery charges, on a store without zones only.
  const zonesOf = async () => (await admin("GET", SHIPPING_ZONES)).data?.zones ?? [];
  const rateLines = (zones) => zones.flatMap((zone) => (zone.rates ?? []).filter((rate) => rate.isActive).map((rate) => `${rate.name} ${rate.feeMinor / 100}`));
  const existing = await zonesOf();
  if (existing.length > 0) {
    log(`  Delivery charges: kept the store's own (${rateLines(existing).join(", ") || "none on"})`);
    return { pack, places, charges: "kept", zones: rateLines(existing) };
  }
  const total = async (level) => (await admin("GET", `${DELIVERY_LOCATIONS}?country=BD&level=${level}&page=1&limit=1`)).data?.pagination?.total ?? 0;
  const deadline = Date.now() + timeoutMs;
  let lastTick = 0;
  for (;;) {
    const [cities, thanas] = [await total(1), await total(2)];
    if (cities > 0 && thanas > 0) break;
    if (Date.now() > deadline) {
      log("  Delivery charges: the places are still loading; add them in the dashboard's Bangladesh step or Settings → Shipping.");
      return { pack, places, charges: "waiting", zones: [] };
    }
    // A stack's minute tick continues the load; without a stack, call the scheduled handler now and then.
    if (scheduledUrl && Date.now() - lastTick > 15_000) {
      lastTick = Date.now();
      await fetchImpl(scheduledUrl, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  const applied = await admin("PUT", `${SHIPPING_ZONES}/template`, { template: "dhaka_two_zone" }, [204, 409]);
  const zones = rateLines(await zonesOf());
  log(`  Delivery charges: ${applied.status === 204 ? "added" : "kept"} (${zones.join(", ")}); change them in Settings → Shipping`);
  return { pack, places, charges: applied.status === 204 ? "added" : "kept", zones };
}

// The dashboard's side of a device signing in to an app
// (routes/app-sign-in.ts): the person types the code from the device in front
// of them, reads which app and device it is, and allows or refuses it; then
// the lists of signed-in devices, theirs and an app's, each with its sign-out.
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  allowAppSignIn,
  endAppSignIn,
  listAppSignIns,
  readTypedAppSignIn,
  refuseAppSignIn,
  typeAppSignInCode,
  type AppSignInView,
} from "@scalius/core/auth/app-sign-ins";
import { sendStaffDeviceAllowedEmail } from "@scalius/core/auth";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { createRoute } from "../../openapi/route";
import { appSignInKey, deviceAppName } from "../../plugins/app-sign-in";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { jsonBody, jsonResponse, messageResponse, successEnvelope } from "../../schemas/responses";
import { AppError, NotFoundError, RateLimitError } from "../../utils/api-error";
import { ok } from "../../utils/api-response";
import { getTrustedClientIp } from "../../utils/client-ip";
import { isWithinRateLimit, RATE_LIMIT_WINDOW_SECONDS } from "../../utils/rate-limit";
import { isTwoStepSession } from "../../utils/two-step-session";
import { adminRouter } from "./admin-router";

const app = adminRouter();
type AdminContext = Context<{ Bindings: Env }>;

const TAGS = ["Admin - App devices"];
/** Codes a minute one address, and the whole store, may try. */
const TRIES_PER_ADDRESS = 20;
const TRIES_PER_STORE = 60;

/** Whoever opens an app may sign a device in to it; `typedDevice` asks for the app the device names. */
const OPENS_APPS = { permission: PERMISSIONS.APPS_VIEW, orOfApp: true } as const;

const signInId = z.string().max(40);
const idBody = { body: jsonBody(z.object({ id: signInId }).strict()) };
const humanOnly = (reason: string) => ({
  exposure: "excluded" as const,
  risk: "security" as const,
  limits: { request: 4096, response: 4096 },
  reason,
  stability: "internal" as const,
});

/** A person's own session past two steps: what giving an agent access asks for too. */
function requireTwoStep(c: AdminContext): void {
  if (!isTwoStepSession(c)) {
    throw new AppError(403, "two_step_required", "Turn on two-step verification in My account, and sign in with it, to sign in a device");
  }
}

const codeOver = () => new NotFoundError("This code is wrong or over. Read it from the device again, or ask the device for a new one.");

const lookupRoute = createRoute({
  method: "post", path: "/lookup", tags: TAGS,
  operationId: "dashboard.app_sign_ins.lookup",
  permission: OPENS_APPS,
  agent: humanOnly("Only a person types the code from the device in front of them."),
  summary: "Take the code a device shows",
  description: "The device names its app and itself with its next question, within seconds: read `/app-sign-ins/typed/{id}` until it did.",
  request: { body: jsonBody(z.object({ userCode: z.string().trim().min(8).max(12) }).strict()) },
  responses: { 200: jsonResponse("The code, taken by you", successEnvelope(z.object({ id: signInId }))) },
});
app.openapi(lookupRoute, async (c) => {
  requireTwoStep(c);
  const within = await isWithinRateLimit(c.env, "RL_STANDARD", "app-sign-in-code", getTrustedClientIp(c), TRIES_PER_ADDRESS)
    && await isWithinRateLimit(c.env, "RL_STANDARD", "app-sign-in-code", "store", TRIES_PER_STORE);
  if (!within) throw new RateLimitError("Too many codes tried. Try again in a minute.", RATE_LIMIT_WINDOW_SECONDS);
  const id = await typeAppSignInCode(c.get("db"), await appSignInKey(c.env), { userCode: c.req.valid("json").userCode, userId: c.get("user").id });
  if (!id) throw codeOver();
  return ok(c, { id });
});

const typedRoute = createRoute({
  method: "get", path: "/typed/{id}", tags: TAGS,
  operationId: "dashboard.app_sign_ins.typed",
  permission: OPENS_APPS,
  agent: humanOnly("Only a person types the code from the device in front of them."),
  summary: "Read which app and device a code you typed belongs to",
  request: { params: z.object({ id: signInId }) },
  responses: {
    200: jsonResponse("The device, once it asked again", successEnvelope(z.object({
      device: z.object({ app: z.object({ id: z.string(), name: z.string() }), name: z.string() }).nullable(),
    }))),
  },
});
app.openapi(typedRoute, async (c) => {
  requireTwoStep(c);
  return ok(c, { device: await typedDevice(c, c.req.valid("param").id) });
});

/** The device behind a code this person typed, null until it asked again; its app is on, takes devices and is one this person opens. */
async function typedDevice(c: AdminContext, id: string): Promise<{ app: { id: string; name: string }; name: string } | null> {
  const typed = await readTypedAppSignIn(c.get("db"), { id, userId: c.get("user").id });
  if (!typed) throw codeOver();
  if (!typed.device) return null;
  const { pluginId, name } = typed.device;
  const appName = await deviceAppName(c.get("db"), pluginId, c.get("adminPermissions"));
  if (!appName) throw codeOver();
  return { app: { id: pluginId, name: appName }, name };
}

const allowRoute = createRoute({
  method: "post", path: "/allow", tags: TAGS,
  operationId: "dashboard.app_sign_ins.allow",
  permission: OPENS_APPS,
  agent: humanOnly("Only a person who holds the device lets it act as them."),
  summary: "Let the device act as you in its app",
  description: "Spends the code. The person gets a security message with the app's and the device's name.",
  request: idBody,
  responses: { 200: jsonResponse("Device allowed", messageResponse) },
});
app.openapi(allowRoute, async (c) => {
  requireTwoStep(c);
  const db = c.get("db");
  const { id } = c.req.valid("json");
  const person = c.get("user");
  const device = await typedDevice(c, id);
  const allowed = device && await allowAppSignIn(db, { id, userId: person.id, sessionId: c.get("session").id });
  if (!allowed) throw codeOver();
  const notice = sendStaffDeviceAllowedEmail({
    db,
    env: c.env as unknown as Record<string, unknown>,
    dashboardUrl: c.env.BETTER_AUTH_URL,
    user: { name: person.name, email: person.email },
    appProviders: requestAppProviders(c),
  }, { appName: device.app.name, deviceName: allowed.deviceName });
  try {
    c.executionCtx.waitUntil(notice);
  } catch {
    await notice;
  }
  return ok(c, { message: "The device is signed in" });
});

const refuseRoute = createRoute({
  method: "post", path: "/refuse", tags: TAGS,
  operationId: "dashboard.app_sign_ins.refuse",
  permission: OPENS_APPS,
  agent: humanOnly("Only a person types the code from the device in front of them."),
  summary: "Refuse the device a code belongs to",
  request: idBody,
  responses: { 200: jsonResponse("Device refused", messageResponse) },
});
app.openapi(refuseRoute, async (c) => {
  requireTwoStep(c);
  if (!(await refuseAppSignIn(c.get("db"), { id: c.req.valid("json").id, userId: c.get("user").id }))) throw codeOver();
  return ok(c, { message: "The device was not signed in" });
});

const signInSchema = z.object({
  id: z.string(),
  app: z.object({ id: z.string(), name: z.string() }),
  deviceName: z.string(),
  /** Who allowed it: the device acts as them. */
  personName: z.string(),
  allowedAt: z.string().datetime(),
  /** To the day: a use is written at most once a day. */
  lastUsedAt: z.string().datetime(),
  /** When it ends if nobody uses it again. */
  expiresAt: z.string().datetime(),
});
const listResponses = { 200: jsonResponse("Signed-in devices", successEnvelope(z.object({ signIns: z.array(signInSchema) }))) };
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const present = (row: AppSignInView): z.infer<typeof signInSchema> => ({
  id: row.id,
  app: { id: row.pluginId, name: row.appName },
  deviceName: row.deviceName,
  personName: row.personName,
  allowedAt: iso(row.allowedAt),
  lastUsedAt: iso(row.lastUsedAt ?? row.allowedAt),
  expiresAt: iso(row.expiresAt),
});

const gone = () => new NotFoundError("This device is already signed out");

const listMineRoute = createRoute({
  method: "get", path: "/", tags: TAGS,
  operationId: "dashboard.app_sign_ins.list",
  permission: { allowAnyAdmin: true },
  agent: { stability: "internal" },
  when: "Use when the staff member asks which phones or card readers are signed in to an app as them.",
  summary: "List the devices signed in to apps as you",
  responses: listResponses,
});
app.openapi(listMineRoute, async (c) =>
  ok(c, { signIns: (await listAppSignIns(c.get("db"), { userId: c.get("user").id })).map(present) }));

const endMineRoute = createRoute({
  method: "delete", path: "/{id}", tags: TAGS,
  operationId: "dashboard.app_sign_ins.end",
  permission: { allowAnyAdmin: true },
  agent: humanOnly("Only the person signs their own device out."),
  summary: "Sign out one of your devices",
  request: { params: z.object({ id: signInId }) },
  responses: { 200: jsonResponse("Device signed out", messageResponse) },
});
app.openapi(endMineRoute, async (c) => {
  if (!(await endAppSignIn(c.get("db"), { id: c.req.valid("param").id, userId: c.get("user").id }))) throw gone();
  return ok(c, { message: "The device is signed out" });
});

const listForAppRoute = createRoute({
  method: "get", path: "/apps/{appId}", tags: TAGS,
  operationId: "dashboard.apps.sign_ins.list",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: { stability: "internal" },
  when: "Use when checking which staff members' phones or card readers are signed in to one app.",
  summary: "List the devices signed in to an app",
  request: { params: z.object({ appId: z.string().max(100) }) },
  responses: listResponses,
});
app.openapi(listForAppRoute, async (c) =>
  ok(c, { signIns: (await listAppSignIns(c.get("db"), { pluginId: c.req.valid("param").appId })).map(present) }));

const endForAppRoute = createRoute({
  method: "delete", path: "/apps/{appId}/{id}", tags: TAGS,
  operationId: "dashboard.apps.sign_ins.end",
  permission: PERMISSIONS.APPS_MANAGE,
  agent: humanOnly("Only a person who manages apps signs someone's device out."),
  summary: "Sign a device out of an app",
  request: { params: z.object({ appId: z.string().max(100), id: signInId }) },
  responses: { 200: jsonResponse("Device signed out", messageResponse) },
});
app.openapi(endForAppRoute, async (c) => {
  const { appId, id } = c.req.valid("param");
  if (!(await endAppSignIn(c.get("db"), { id, pluginId: appId }))) throw gone();
  return ok(c, { message: "The device is signed out" });
});

export const adminAppSignInRoutes = app;

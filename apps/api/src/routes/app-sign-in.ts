// A device outside the dashboard signs in to one app (plugins/app-sign-in.ts,
// packages/plugin-sdk/docs/apps.md "Devices outside the dashboard"): it asks
// for a code, shows it, and asks until a staff member allowed it on the
// dashboard's own page (routes/admin/app-sign-ins.ts). Nothing here says who
// the person is, and no code, token or device name is ever logged.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { cleanAgentLabel } from "@scalius/shared/agent-label";
import { joinPlatformUrl } from "@scalius/shared/platform-config";
import { PLUGIN_ID_PATTERN } from "@scalius/shared/plugins";
import {
  APP_SIGN_IN_CODE_SECONDS,
  APP_SIGN_IN_POLL_SECONDS,
  DEVICE_CODE_PATTERN,
  collectAppSignIn,
  endAppSignIn,
  startAppSignIn,
} from "@scalius/core/auth/app-sign-ins";
import { createRoute } from "../openapi/route";
import { appSignInKey, appSignInTokenOf, deviceAppName } from "../plugins/app-sign-in";
import { jsonBody, jsonResponse } from "../schemas/responses";
import { AppError, NotFoundError, RateLimitError, ServiceUnavailableError, UnauthorizedError } from "../utils/api-error";
import { getTrustedClientIp } from "../utils/client-ip";
import { isWithinRateLimit, RATE_LIMIT_WINDOW_SECONDS } from "../utils/rate-limit";

const app = new OpenAPIHono<{ Bindings: Env }>();

/** Codes a minute one address, and the whole store, may ask for. */
const STARTS_PER_ADDRESS = 10;
const STARTS_PER_STORE = 60;

const startRoute = createRoute({
  method: "post", path: "/start", tags: ["App device sign-in"],
  operationId: "system.app_sign_in.start",
  agent: { exposure: "device", risk: "security", limits: { request: 4096, response: 4096 }, sensitive: true },
  summary: "Ask for a code that signs a device in to an app",
  description: "For an app's own phone app, card reader or other device outside the dashboard. Show `userCode` and `verificationUri` to the person holding the device, keep `deviceCode` to yourself, and ask `/app-sign-in/token` every `intervalSeconds` until they allowed it. The code lives ten minutes and works once. Nothing is stored until a person typed it.",
  request: { body: jsonBody(z.object({
    appId: z.string().regex(PLUGIN_ID_PATTERN),
    // The name the device gives itself: cleaned as it enters, shown to the person who allows it.
    deviceName: z.string().max(400).transform((value) => cleanAgentLabel(value, 80)).pipe(z.string().min(1)),
  }).strict()) },
  onlyErrors: [400, 404, 429, 500, 503],
  responses: { 200: jsonResponse("Code to show", z.object({
    deviceCode: z.string(),
    userCode: z.string(),
    verificationUri: z.string().url(),
    intervalSeconds: z.number(),
    expiresInSeconds: z.number(),
  })) },
});
app.openapi(startRoute, async (c) => {
  const { appId, deviceName } = c.req.valid("json");
  const within = await isWithinRateLimit(c.env, "RL_STANDARD", "app-sign-in-start", getTrustedClientIp(c), STARTS_PER_ADDRESS)
    && await isWithinRateLimit(c.env, "RL_STANDARD", "app-sign-in-start", "store", STARTS_PER_STORE);
  if (!within) throw new RateLimitError("Too many devices asked to sign in. Try again in a minute.", RATE_LIMIT_WINDOW_SECONDS);
  if (!(await deviceAppName(c.get("db"), appId))) throw new NotFoundError("This store has no app with this id that takes devices");
  const dashboard = c.env.BETTER_AUTH_URL?.trim();
  if (!dashboard) throw new ServiceUnavailableError("The dashboard's address is not set up on this store");
  const { deviceCode, userCode } = await startAppSignIn(await appSignInKey(c.env), { pluginId: appId, deviceName });
  return c.json({
    deviceCode,
    userCode,
    verificationUri: joinPlatformUrl(dashboard, "/device"),
    intervalSeconds: APP_SIGN_IN_POLL_SECONDS,
    expiresInSeconds: APP_SIGN_IN_CODE_SECONDS,
  }, 200);
});

const tokenRoute = createRoute({
  method: "post", path: "/token", tags: ["App device sign-in"],
  operationId: "system.app_sign_in.token",
  agent: { exposure: "device", risk: "security", limits: { request: 4096, response: 4096 }, sensitive: true },
  summary: "Collect a device's token once a person allowed it",
  description: "Answers 202 while nobody typed the code or decided, the token once they allowed the device (the same one again for ten minutes after that, so a lost answer is asked again), and 410 when the code was refused, used up or is over. Send the token as `Authorization: Bearer` to the app's admin routes that its manifest marks `external`; keep it where the device keeps its secrets.",
  request: { body: jsonBody(z.object({ deviceCode: z.string().regex(DEVICE_CODE_PATTERN) }).strict()) },
  onlyErrors: [400, 429, 500],
  responses: {
    200: jsonResponse("The device is signed in", z.object({ status: z.literal("allowed"), token: z.string() })),
    202: jsonResponse("Nobody decided yet", z.object({ status: z.literal("waiting"), intervalSeconds: z.number() })),
    410: { description: "The code is over: ask for a new one" },
  },
});
app.openapi(tokenRoute, async (c) => {
  const answer = await collectAppSignIn(c.get("db"), await appSignInKey(c.env), c.req.valid("json").deviceCode);
  if (answer.status === "waiting") return c.json({ status: answer.status, intervalSeconds: APP_SIGN_IN_POLL_SECONDS }, 202);
  if (answer.status === "over") throw new AppError(410, "sign_in_over", "This code is over. Ask for a new one.");
  return c.json(answer, 200);
});

const endRoute = createRoute({
  method: "post", path: "/end", tags: ["App device sign-in"],
  operationId: "system.app_sign_in.end",
  agent: { exposure: "device", risk: "security", limits: { request: 4096, response: 4096 } },
  summary: "Sign the calling device out of its app",
  description: "Ends the sign-in behind the bearer token. Answers the same when it had already ended.",
  request: { body: jsonBody(z.object({}).strict()) },
  onlyErrors: [400, 401, 429, 500],
  responses: { 200: jsonResponse("The device is signed out", z.object({ status: z.literal("ended") })) },
});
app.openapi(endRoute, async (c) => {
  const token = appSignInTokenOf(c.req.header("Authorization"));
  if (!token) throw new UnauthorizedError("Send the device's own token");
  await endAppSignIn(c.get("db"), { token });
  return c.json({ status: "ended" as const }, 200);
});

export const appSignInRoutes = app;

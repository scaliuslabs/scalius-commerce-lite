// A browser's checkout against the real routes, for tests: the storefront's
// own sequence (`runStorefrontContextCheckout`: put the cart in the browser's
// context, then validate, quote or submit) over an app with the order and
// storefront-context routes. One helper is one browser: its context carries
// over from call to call, as the storefront's cookie does.
import { OpenAPIHono } from "@hono/zod-openapi";
import { getDb } from "@scalius/database/client";
import {
  runStorefrontContextCheckout,
  type StorefrontContextCheckoutStep,
  type StorefrontContextSession,
} from "@scalius/shared/storefront-context-checkout";
import { trackBackground } from "../../../../scripts/test-background.mjs";
import { agentPrincipalMiddleware } from "../middleware/agent-principal";
import { orderRoutes } from "../routes/storefront-orders";
import { storefrontAgentContextRoutes } from "../routes/storefront-agent-contexts";
import { errorResponseFromError } from "../utils/api-response";

/** The step a storefront path asked for before checkout ran on the context. */
export const STOREFRONT_CHECKOUT_PATHS: Record<string, StorefrontContextCheckoutStep> = {
  "/orders/cart-validation": "validate",
  "/orders/tax-quote": "quote",
  "/orders": "submit",
};

export interface StorefrontCheckoutAnswer<T = Record<string, unknown>> {
  status: number;
  headers: Headers;
  json: { success?: boolean; data: T; error?: { code?: string; message: string; details?: Record<string, unknown> } };
}

/** An app with the buyer routes a browser checkout uses (mounted at /api/v1). */
export function storefrontCheckoutApp(env: Env, configure?: (app: OpenAPIHono<{ Bindings: Env }>) => void) {
  const app = new OpenAPIHono<{ Bindings: Env }>().basePath("/api/v1");
  app.onError((error, c) => {
    const { body, status } = errorResponseFromError(error);
    return c.json(body, status);
  });
  app.use("*", async (c, next) => {
    c.set("db", getDb(env));
    await next();
  });
  configure?.(app);
  app.use("/storefront/agent-contexts/*", agentPrincipalMiddleware);
  app.route("/storefront/agent-contexts", storefrontAgentContextRoutes);
  app.route("/orders", orderRoutes);
  return app;
}

/**
 * One browser's checkout: `checkout(step, request)` takes the storefront's
 * request shape (items, delivery selection and codes beside the buyer's
 * facts) and answers as the context step does. Background work is awaited.
 */
export function storefrontBrowser(
  env: Env,
  options: {
    app?: OpenAPIHono<{ Bindings: Env }>;
    headers?: Record<string, string>;
    executionCtx?: ExecutionContext;
  } = {},
) {
  const app = options.app ?? storefrontCheckoutApp(env);
  let session: StorefrontContextSession | null = null;
  const waits: Promise<unknown>[] = [];
  const ctx = options.executionCtx ?? {
    waitUntil: (promise: Promise<unknown>) => { trackBackground(promise); waits.push(promise); },
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext;
  const fetchApi = (path: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
    Promise.resolve(app.request(path, init, env, ctx));

  async function checkout<T = Record<string, unknown>>(
    step: StorefrontContextCheckoutStep,
    request: Record<string, unknown>,
    stepOptions: { headers?: Record<string, string>; expectedRevision?: number } = {},
  ): Promise<StorefrontCheckoutAnswer<T>> {
    const result = await runStorefrontContextCheckout(fetchApi, session, step, request, {
      headers: { ...options.headers, ...stepOptions.headers },
      ...(stepOptions.expectedRevision !== undefined ? { expectedRevision: stepOptions.expectedRevision } : {}),
    });
    session = result.session.contextId ? result.session : session;
    const json = await result.response.json() as StorefrontCheckoutAnswer<T>["json"];
    await Promise.all(waits.splice(0));
    return { status: result.response.status, headers: result.response.headers, json };
  }

  return {
    app,
    checkout,
    /** The storefront path a test asked for before (`/orders/tax-quote`), run as its context step. */
    request<T = Record<string, unknown>>(path: string, body: Record<string, unknown>, headers?: Record<string, string>) {
      const step = STOREFRONT_CHECKOUT_PATHS[path];
      if (!step) throw new Error(`Not a storefront checkout path: ${path}`);
      return checkout<T>(step, body, headers ? { headers } : {});
    },
    get session() {
      return session;
    },
    forget() {
      session = null;
    },
  };
}

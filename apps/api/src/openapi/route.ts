// Every /api/v1 route is one `createRoute` call that says everything about its
// operation: path, schemas and responses, and beside them the staff
// permission it needs, how an agent may call it and when. The
// contract generator (`pnpm generate:sdk`) reads these fields into the OpenAPI
// document's `x-scalius-*` metadata, the agent manifest and the permission
// table the admin boundary asks (packages/core/src/auth/rbac/route-permissions).
import { createRoute as createOpenApiRoute, type RouteConfig } from "@hono/zod-openapi";
import type { RoutePermission } from "@scalius/core/auth/rbac/route-permissions/shared";
import type { PermissionName } from "@scalius/core/auth/rbac/types";
import { conflictResponse, errorResponses, serviceUnavailableResponse } from "../schemas/responses";
import { refuseNulCharacters } from "../utils/nul-characters";
import type { OperationRegistryEntry } from "./operation-registry/entry";

/** The refusals a route can name by status alone; one with its own body or description goes in `responses`. */
const REFUSALS = { ...errorResponses, 409: conflictResponse, 503: serviceUnavailableResponse };
type RefusalStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;
/** What any route may answer: a bad request, no access, nothing there, too fast, a fault of ours. */
const COMMON = Object.keys(errorResponses).map(Number) as RefusalStatus[];

/** What a route says about its operation beside its OpenAPI config. */
export interface OperationPolicy {
  /** The staff permission (required on every dashboard route); an app's scope and an agent's grant reach it through the same rule. */
  permission?: PermissionName | RoutePermission;
  /**
   * What an app needs beside `permission`: a permission a part of the answer
   * asks for. Staff (and an assistant) without it get the answer with that
   * part left out; an app gets every field its types name, or a refusal.
   */
  appPermission?: PermissionName;
  /**
   * What a body option asks for beside `permission`: a permission by the name
   * of the top-level body field. A request that turns the option on (`true`,
   * or a value that is not empty) is refused without it. The dashboard router
   * asks (`routes/admin/option-permissions.ts`), so a handler never does.
   */
  optionPermissions?: Readonly<Record<string, PermissionName>>;
  /** How an agent may call it: only the reviewed deviations from the defaults (operation-registry/entry.ts). */
  agent?: OperationRegistryEntry;
  /** The "Use when ..." routing line an agent chooses by: at most 240 characters, the merchant's words. */
  when?: string;
}

/** The refusals a route documents beside its `responses`. */
export interface Refusals {
  /** Statuses it answers besides the common ones: `errors: [409]`. */
  errors?: readonly RefusalStatus[];
  /** Exactly these, for a route that cannot answer every common one. */
  onlyErrors?: readonly RefusalStatus[];
}

/**
 * One route's config. A body it takes is always `required`: without that
 * `@hono/zod-openapi` hands a request sent with no body to the handler as an
 * unchecked `{}`. With it that `{}` runs the schema, so only a schema whose
 * every field is optional takes an empty request.
 */
export function createRoute<P extends string, R extends Omit<RouteConfig, "path"> & { path: P } & OperationPolicy & Refusals>(
  { errors = [], onlyErrors, ...config }: R,
): R & { getRoutingPath(): string } {
  const refusals = Object.fromEntries((onlyErrors ?? [...COMMON, ...errors]).map((status) => [status, REFUSALS[status]]));
  const own = config.middleware === undefined ? [] : Array.isArray(config.middleware) ? config.middleware : [config.middleware];
  const request = config.request?.body ? { ...config.request, body: { ...config.request.body, required: true } } : config.request;
  return createOpenApiRoute({ ...config, ...(request ? { request } : {}), middleware: [refuseNulCharacters, ...own], responses: { ...refusals, ...config.responses } } as unknown as R);
}

/** Takes the policy fields off a generated OpenAPI operation, which spreads every field of its route's config. */
export function takeOperationPolicy(operation: Record<string, unknown>): OperationPolicy {
  const { permission, appPermission, optionPermissions, agent, when } = operation as OperationPolicy;
  for (const field of ["permission", "appPermission", "optionPermissions", "agent", "when"]) delete operation[field];
  return { permission, appPermission, optionPermissions, agent, when };
}

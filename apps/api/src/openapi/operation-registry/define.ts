// One declaration per operation: its route (path, method, schemas, and the
// summary an approval shows), staff permission, agent registry row, "Use
// when" line, request mapping and prepare. Nothing else names them: the route
// file serves `route` with `input`, and the contract generator writes the
// small index (generated/declared-operations.gen.ts) that the registry, the
// permission resolver and agent-access/prepare.ts read, so the admin boundary
// never loads a declaration's services on a cold start. A declaration imports
// schemas, services and request helpers, never a router.
//
// To migrate an operation (declared.census.test.ts counts the rest): move its
// `createRoute` config, request mapping and prepare into `operations/` with
// `defineOperation`, delete its registry row, "Use when" line, core
// route-permission entry and prepare.ts entry, add it to `DECLARED_OPERATIONS`
// and run `pnpm regen`: the generated contract must not change.
import { createRoute, type RouteConfig } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Database } from "@scalius/database/client";
import type { RoutePermission } from "@scalius/core/auth/rbac/route-permissions/shared";
import type { OperationRegistryEntry } from "./entry";

/** The request as the route's validators hand it over. */
/* eslint-disable @typescript-eslint/no-explicit-any -- each declaration types its own request. */
export interface ValidatedRequest {
  param: any;
  json: any;
  header: any;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface OperationDeclaration<R extends RouteConfig & { operationId: string }, Input> {
  /** Its router's mount below /api/v1 (runtime/route-table.ts); `route.path` is relative to it. */
  mount: string;
  /** As `createRoute` takes it; `summary` is the approval's change row (mcp/confirm-summary.ts). */
  route: R;
  /** The staff permission; an app's scope and an agent's grant reach it through the same rule. */
  permission: RoutePermission;
  /** The agent registry row: only the reviewed deviations from its defaults (entry.ts). */
  agent: OperationRegistryEntry;
  /** The "Use when ..." routing line (at most 240 characters, the merchant's words). */
  when: string;
  /** The validated request as the service's input: the handler and the prepare both run it. */
  input: (c: Context, db: Database, request: ValidatedRequest) => Promise<Input>;
  /** Every read and refusal of the write, writing nothing, run before an approval is asked. */
  prepare?: (c: Context, db: Database, input: Input) => Promise<unknown>;
}

export type DeclaredOperation<R extends RouteConfig & { operationId: string } = RouteConfig & { operationId: string }, Input = unknown> =
  OperationDeclaration<R, Input> & {
    operationId: R["operationId"];
    /** The full path template below /api/v1, as the contract names it. */
    pathTemplate: string;
    /** The path pattern the permission resolver matches (`/api/v1/admin/orders/*\/refund`). */
    permissionPattern: string;
  };

/** Declares one operation (see the top of this file). */
export function defineOperation<const R extends RouteConfig & { operationId: string }, Input>(
  declaration: OperationDeclaration<R, Input>,
): DeclaredOperation<R, Input> {
  if (declaration.when.length > 240 || !declaration.when.startsWith("Use when")) {
    throw new Error(`${declaration.route.operationId}: its "when" line starts "Use when" and is at most 240 characters.`);
  }
  const pathTemplate = `${declaration.mount}${declaration.route.path}`;
  return {
    ...declaration,
    route: createRoute(declaration.route),
    operationId: declaration.route.operationId,
    pathTemplate,
    permissionPattern: `/api/v1${pathTemplate}`.replace(/\{[^}]+\}/g, "*"),
  };
}

/** The validated request of a declared operation's route, for its `input`. */
export function validatedRequest(c: { req: { valid: (target: never) => unknown } }): ValidatedRequest {
  const valid = (target: string) => (c.req.valid as (target: string) => unknown).call(c.req, target);
  return { param: valid("param") ?? {}, json: valid("json"), header: valid("header") ?? {} };
}

/** What the admin boundary needs of a declared operation (generated/declared-operations.gen.ts). */
export interface DeclaredOperationIndexRow {
  operationId: string;
  method: string;
  permissionPattern: string;
  permission: RoutePermission;
  agent: OperationRegistryEntry;
  when: string;
  prepared: boolean;
}

/** A declared operation's index row. */
export function declaredOperationIndexRow(operation: DeclaredOperation<RouteConfig & { operationId: string }, unknown>): DeclaredOperationIndexRow {
  return {
    operationId: operation.operationId,
    method: String(operation.route.method).toUpperCase(),
    permissionPattern: operation.permissionPattern,
    permission: operation.permission,
    agent: operation.agent,
    when: operation.when,
    prepared: operation.prepare !== undefined,
  };
}

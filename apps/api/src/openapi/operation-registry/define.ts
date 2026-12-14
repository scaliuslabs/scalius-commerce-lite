// One declaration per operation. Before this, an operation was written down
// in up to seven places: its route (path, method, schemas), its staff
// permission (packages/core route-permissions), its registry row (risk,
// retry key, batch), its "Use when" line, its prepare (agent-access/
// prepare.ts), its approval wording and the request mapping the route and the
// prepare share. A declared operation carries all of them; the route table,
// the permission resolver (route-permissions.ts), the registry (index.ts) and
// the prepare table (agent-access/prepare.ts) read it, and none is written by
// hand again.
//
// A declaration module imports schemas, services and request helpers only,
// never a router: the registry and the permission resolver import it, and
// every router already reaches them. The route file implements it:
//
//   app.openapi(ORDER_REFUND.route, async (c) => {
//     const input = await ORDER_REFUND.input(c, c.get("db"), validated(c));
//     ...
//   });
//
// Migrating the next operation (declared.census.test.ts lists the rest):
// 1. move its `createRoute` config, body schemas and request mapping into a
//    declaration under `operations/` with `defineOperation`;
// 2. move its registry row (`agent`), its "Use when" line (`when`) and its
//    permission (`permission`) in, deleting them from the domain tables and
//    from packages/core route-permissions;
// 3. move its prepare in (`prepare`, reading the mapped input), deleting it
//    from agent-access/prepare.ts;
// 4. add it to `DECLARED_OPERATIONS` (declared.ts), take it off the census
//    and run `pnpm regen`: the generated contract must not change.
import { createRoute, type RouteConfig } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Database } from "@scalius/database/client";
import type { RoutePermission } from "@scalius/core/auth/rbac/route-permissions/shared";
import type { OperationRegistryEntry } from "./entry";

/** The request as the route's validators hand it to the handler (and the prepare: agent-access/prepare.ts). */
/* eslint-disable @typescript-eslint/no-explicit-any -- each declaration types its own request; the shared shape is the validators' output. */
export interface ValidatedRequest {
  param: any;
  json: any;
  header: any;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface OperationDeclaration<R extends RouteConfig & { operationId: string }, Input> {
  /**
   * Where the operation's router is mounted below /api/v1 (runtime/route-table.ts);
   * `route.path` is relative to it. The census checks the joined path against the contract.
   */
  mount: string;
  /**
   * The route, as `createRoute` takes it. Its `summary` is the approval
   * wording: the change row an approval shows (agent-access/mcp/confirm-summary.ts).
   */
  route: R;
  /** The staff permission; an app's scope and an agent's grant reach it through the same rule. */
  permission: RoutePermission;
  /** The agent registry row: only the reviewed deviations from its defaults (entry.ts). */
  agent: OperationRegistryEntry;
  /** The "Use when ..." routing line (at most 240 characters, the merchant's words). */
  when: string;
  /** The validated request as the service's input: the handler and the prepare both run it. */
  input: (c: Context, db: Database, request: ValidatedRequest) => Promise<Input>;
  /**
   * Every read and refusal of the write, writing nothing: an agent's change is
   * prepared before anyone is asked to approve it (agent-access/prepare.ts).
   */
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

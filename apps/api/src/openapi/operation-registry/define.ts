// An operation whose request mapping its approval also runs: its route and
// policy (openapi/route.ts), and beside them the validated request as the
// service's input, which the handler and the prepare both take. The route file
// serves `route` with `input`; agent-access/prepare.ts loads the declaration
// when an owner is asked to approve the write. A declaration imports schemas,
// services and request helpers, never a router.
import type { RouteConfig } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Database } from "@scalius/database/client";
import { createRoute, type OperationPolicy, type Refusals } from "../route";

/** The request as the route's validators hand it over. */
/* eslint-disable @typescript-eslint/no-explicit-any -- each declaration types its own request. */
export interface ValidatedRequest {
  param: any;
  json: any;
  header: any;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface OperationDeclaration<R extends RouteConfig & Refusals & { operationId: string }, Input>
  extends Required<Omit<OperationPolicy, "optionPermissions" | "appPermission">>, Pick<OperationPolicy, "optionPermissions"> {
  /** As `createRoute` takes it; `summary` is the approval's change row (mcp/confirm-summary.ts). */
  route: R;
  /** The validated request as the service's input: the handler and the prepare both run it. */
  input: (c: Context, db: Database, request: ValidatedRequest) => Promise<Input>;
  /** Every read and refusal of the write, writing nothing, run before an approval is asked. */
  prepare: (c: Context, db: Database, input: Input) => Promise<unknown>;
}

/** Declares one operation (see the top of this file). */
export function defineOperation<const R extends RouteConfig & Refusals & { operationId: string }, Input>(
  { route, permission, optionPermissions, agent, when, ...declaration }: OperationDeclaration<R, Input>,
) {
  return { ...declaration, route: createRoute({ ...route, permission, ...(optionPermissions ? { optionPermissions } : {}), agent, when }) };
}

/** The validated request of a declared operation's route, for its `input`. */
export function validatedRequest(c: { req: { valid: (target: never) => unknown } }): ValidatedRequest {
  const valid = (target: string) => (c.req.valid as (target: string) => unknown).call(c.req, target);
  return { param: valid("param") ?? {}, json: valid("json"), header: valid("header") ?? {} };
}

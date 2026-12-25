// Who a dashboard request acts as. An app's call runs with a `user` that is
// the staff member running its admin route, else the Super Admin who approved
// the app (plugins/admin-request.ts), so route code never reads the request's
// `user` to record who acted: an app is recorded as itself, never as that person (request-actor.test.ts holds every
// route module of an app-available write to these helpers).
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { AppError, ForbiddenError, UnauthorizedError } from "../../utils/api-error";

/** Any request context: these helpers read only its caller variables. */
type RequestContext = { get(key: "user" | "pluginPrincipal"): unknown };

/** The calling app's id, or null for staff and agents. */
export function requestAppId(c: RequestContext): string | null {
  return (c.get("pluginPrincipal") as { pluginId?: string } | undefined)?.pluginId ?? null;
}

/** The signed-in staff member (an agent's owner), or null for an app or no session. */
export function requestStaffUser(c: RequestContext): { id: string; email?: string; isSuperAdmin?: boolean } | null {
  if (requestAppId(c)) return null;
  const user = c.get("user") as { id?: string; email?: string; isSuperAdmin?: boolean } | undefined;
  return user?.id ? { id: user.id, email: user.email, isSuperAdmin: user.isSuperAdmin } : null;
}

/**
 * Who acted, for a column that names any actor (stock movements, documents,
 * bulk runs, theme and menu publishes, customer history): `app:<id>` for an
 * app, the staff member's id otherwise.
 */
export function requestActorId(c: RequestContext): string | null {
  const app = requestAppId(c);
  return app ? `app:${app}` : requestStaffUser(c)?.id ?? null;
}

/**
 * The principal a retry key or attempt belongs to, and the actor an app line
 * names: `app:<id>` for an app, the staff member's id otherwise. A request
 * with neither is refused, so no two callers ever share a scope.
 */
export function requireActorId(c: RequestContext, signInMessage: string): string {
  const id = requestActorId(c);
  if (!id) throw new UnauthorizedError(signInMessage);
  return id;
}

/**
 * The staff member who acted, for a column that references a staff account
 * (an order's timeline, a released hold, an issued gift card, a webhook's
 * creator): null for an app, which the audit log and the record's own app
 * attribution name instead.
 */
export function requestStaffId(c: RequestContext): string | null {
  return requestStaffUser(c)?.id ?? null;
}

/** A staff member's own action (their inbox, saved replies, review moderation, device tokens): an app is refused. */
export function requireStaffId(c: RequestContext, signInMessage: string): string {
  if (requestAppId(c)) throw new ForbiddenError("This is a staff member's own action; an app cannot take it.");
  const id = requestStaffId(c);
  if (!id) throw new UnauthorizedError(signInMessage);
  return id;
}

/**
 * What only the store owner may do, whatever a role holds: decide who can sign
 * in as whom, and where staff links go. An app is refused (its run carries the
 * owner who approved it); the owner's agent gets here only with the owner's own
 * approval of the change.
 */
export function requireStoreOwner(c: RequestContext, message: string): { id: string } {
  const user = requestStaffUser(c);
  if (user?.isSuperAdmin !== true) throw new ForbiddenError(message);
  return user;
}

/**
 * Recording money received, on whatever request carries it (a payment, an
 * order placed as paid, a counter sale's tenders, cash taken at a hand-over,
 * cash on delivery collected): the caller holds the right to record payments,
 * an app by its `write_payments` scope.
 */
export function requireRecordPayment(c: { get(key: "adminPermissions" | "pluginPrincipal"): unknown }): void {
  if ((c.get("adminPermissions") as ReadonlySet<string> | undefined)?.has(PERMISSIONS.ORDERS_RECORD_PAYMENT)) return;
  const app = c.get("pluginPrincipal") as { operator?: unknown } | undefined;
  if (app && !app.operator) throw new AppError(403, "app_scope_required", "Recording money received needs the write_payments scope, approved by the store's owner.");
  throw new ForbiddenError(app
    ? "Recording money received needs the app's write_payments scope and your own permission to record payments."
    : "You don't have permission to record payments.");
}

/**
 * The staff account an app's conversation line stands on (a staff line needs
 * one): the Super Admin who approved the app, while the line names the app
 * itself (`author_app_id`). Null for staff, agents or no app. Never use it to
 * record who acted.
 */
export function requestAppApproverId(c: RequestContext): string | null {
  if (!requestAppId(c)) return null;
  return (c.get("user") as { id?: string } | undefined)?.id ?? null;
}

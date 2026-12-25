// A route states what each stronger option of its body needs
// (`optionPermissions` in createRoute, openapi/route.ts); this asks for it.
import type { OperationPolicy } from "../../openapi/route";
import { ForbiddenError } from "../../utils/api-error";

function isTurnedOn(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null && value !== false && value !== "";
}

/** Refuses a body that turns on an option the caller lacks the permission for. Without known permissions every option is refused. */
export function assertOptionPermissions(
  route: Pick<OperationPolicy, "optionPermissions">,
  body: unknown,
  permissions: ReadonlySet<string> | undefined,
): void {
  if (!route.optionPermissions || typeof body !== "object" || body === null) return;
  for (const [field, permission] of Object.entries(route.optionPermissions)) {
    if (!Object.hasOwn(body, field) || !isTurnedOn((body as Record<string, unknown>)[field])) continue;
    if (permissions?.has(permission)) continue;
    throw new ForbiddenError(`"${field}" needs the permission ${permission}.`);
  }
}

import { translate } from "~/i18n";
import { apiRefusalKey, apiRefusalMessages, serviceRefusal } from "~/i18n/api-refusals";
import { saveBarMessages } from "~/i18n/save-bar";
import { classifyAdminError, readAdminApiError } from "./admin-api-error";
import { readApiFieldIssues } from "./api-field-errors";
import { MerchantError } from "./merchant-error";

/**
 * What went wrong with an API call, in words a merchant can act on, in the
 * dashboard's language:
 * - a validation list, by its per-field words (`api-field-errors.ts`);
 * - a refusal with a catalog entry (`i18n/api-refusals.ts`), from the catalog;
 * - any other refusal the merchant can act on, as the screen's own `fallback`
 *   and then the server's reason (`merchantReason`): without it the screen
 *   only says that it failed, never why.
 * The API's messages are English, and some are written for developers and
 * agents ("Sign in again to use an Idempotency-Key."): those, and any thrown
 * `Error`, get the `fallback` alone. Only a `MerchantError` carries a message
 * already worded for the merchant.
 */
export function getServerFnError(error: unknown, fallback?: string): string {
  // Before the refusal it may carry as its cause: the page has worded that one already.
  if (error instanceof MerchantError && error.message) return error.message;
  const kind = classifyAdminError(error);
  if (kind === "server") return translate(saveBarMessages, "serverError");
  const api = readAdminApiError(error);
  if (api?.status != null) {
    // A lost session says what happened and what to do, never the API's cookie wording.
    if (api.status === 401) return translate(saveBarMessages, "sessionLost");
    const issues = readApiFieldIssues(error);
    if (issues && hasIssueList(error)) return issues[0]!.message;
    const service = serviceRefusal(api.code, api.details);
    if (service) return translate(apiRefusalMessages, service.key, service.params);
    const key = apiRefusalKey(api.code);
    // `conflict` is every refusal without a code of its own: its reason is in the words, when it gives one.
    const reason = key && key !== "conflict" ? null : merchantReason(api.status, error);
    if (key && !reason) return translate(apiRefusalMessages, key);
    if (reason) return fallback ? translate(apiRefusalMessages, "reason", { failed: fallback, reason }) : translate(apiRefusalMessages, "reasonAlone", { reason });
    // A refusal is not "our side": without a screen's own words it says it did not go through.
    return fallback ?? translate(apiRefusalMessages, "refused");
  }
  if (kind === "network") return translate(saveBarMessages, "offline");
  return fallback ?? translate(saveBarMessages, "serverError");
}

const REASON_STATUSES: ReadonlySet<number> = new Set([400, 409, 422]);
/** An id (`prod_9`), a field path (`items.0.quantity`), a field or type name (`shippingMinor`) or a header (`Idempotency-Key`). */
const DEVELOPER_WORDS = /[A-Za-z0-9]_[A-Za-z0-9]|[a-z]\.[a-z0-9]|\b[a-z]+[A-Z]|\b[A-Z][a-z]+-[A-Z]|[{}`<>]/;

/** The server's reason, when it is a sentence for a person: a whole sentence with nothing of the API's own vocabulary in it. */
function merchantReason(status: number, error: unknown): string | null {
  const message = error instanceof Error ? error.message.trim() : "";
  const sentence = /^[A-Z\d"“#].* .*[.!?]$/s.test(message) && message.length <= 400;
  return REASON_STATUSES.has(status) && sentence && !DEVELOPER_WORDS.test(message) ? message : null;
}

/** Whether a refusal carries a list of rejected fields (not a single message the API wrote). */
function hasIssueList(error: unknown): boolean {
  const details = readAdminApiError(error)?.details;
  return (
    (error instanceof Error && error.message.trim().startsWith("[")) ||
    Array.isArray(details) ||
    (typeof details === "object" && details !== null && "issues" in details)
  );
}

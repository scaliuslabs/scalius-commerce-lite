import { translate } from "~/i18n";
import { SERVER_WORDS_CODES, apiRefusalKey, apiRefusalMessages } from "~/i18n/api-refusals";
import { saveBarMessages } from "~/i18n/save-bar";
import { classifyAdminError, readAdminApiError } from "./admin-api-error";
import { readApiFieldIssues } from "./api-field-errors";
import { MerchantError } from "./merchant-error";

/**
 * What went wrong with an API call, in words a merchant can act on, in the
 * dashboard's language. The API's own message is English written for
 * developers and agents ("Sign in again to use an Idempotency-Key."), so it
 * is never shown as it is, except:
 * - a validation list, shown as its per-field words (`api-field-errors.ts`);
 * - a refusal whose code names specifics worth the English (`SERVER_WORDS_CODES`).
 * A refusal with a catalog entry (`i18n/api-refusals.ts`) is worded from the
 * catalog; any other refusal, and any thrown `Error`, gets the screen's own
 * `fallback`. Only a `MerchantError` carries a message already worded for the
 * merchant.
 */
export function getServerFnError(error: unknown, fallback?: string): string {
  const kind = classifyAdminError(error);
  if (kind === "server") return translate(saveBarMessages, "serverError");
  const api = readAdminApiError(error);
  if (api?.status != null) {
    // A lost session says what happened and what to do, never the API's cookie wording.
    if (api.status === 401) return translate(saveBarMessages, "sessionLost");
    const issues = readApiFieldIssues(error);
    if (issues && hasIssueList(error)) return issues[0]!.message;
    const key = apiRefusalKey(api.code);
    if (key) return translate(apiRefusalMessages, key);
    const own = error instanceof Error ? error.message.trim() : "";
    if (api.code && SERVER_WORDS_CODES.has(api.code) && own && !own.startsWith("API error")) return own;
    // A refusal is not "our side": without a screen's own words it says it did not go through.
    return fallback ?? translate(apiRefusalMessages, "refused");
  }
  if (kind === "network") return translate(saveBarMessages, "offline");
  if (error instanceof MerchantError && error.message) return error.message;
  return fallback ?? translate(saveBarMessages, "serverError");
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

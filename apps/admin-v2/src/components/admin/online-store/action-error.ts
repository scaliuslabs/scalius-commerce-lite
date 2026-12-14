import { translate } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";
import { getServerFnError } from "~/lib/api-helpers";

/**
 * What a failed immediate action (add, move, delete) tells the merchant: the
 * dashboard's words for the refusal (`getServerFnError`), never the API's
 * English or raw server or network text.
 */
export function actionErrorText(error: unknown): string {
  return getServerFnError(error, translate(onlineStoreCommonMessages, "actionFailed"));
}

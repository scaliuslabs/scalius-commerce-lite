// How a sender of the store's email stands, decided and worded once: the Email
// page's badge and the line on Settings, Notifications say the same.
import type { getApiV1AdminSettingsEmail } from "@scalius/api-client/sdk";
import type { ApiResult } from "~/lib/api";

type Rows = ApiResult<typeof getApiV1AdminSettingsEmail>["rows"];
export type EmailState = Rows["store"]["state"] | "trial";

/** A trial mode is worth more than a passed test: the test went to an address of the account's own. */
export const emailStateOf = ({ state, trial }: Pick<Rows["store"], "state" | "trial">): EmailState => (trial && (state === "untested" || state === "ready") ? "trial" : state);

/** Its word in `emailStateMessages`. */
export const emailStateWord = (row: keyof Rows, state: EmailState) => (state === "off" ? `off.${row}` as const : state);

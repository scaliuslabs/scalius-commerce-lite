// The press that ends a parcel, and what a parcel's refusals say. Loaded with the parcel that asks.
import { postApiV1AdminOrdersByIdShipmentsByShipmentIdBack } from "@scalius/api-client/sdk";
import { formatDateTime, translate } from "~/i18n";
import { parcelMessages } from "~/i18n/parcel";
import { toast } from "~/lib/toast";
import { readAdminApiError } from "../admin-api-error";
import { apiData, type ApiBody } from "../api";
import { useOrderCommand } from "./orders";

const msg = (key: keyof typeof parcelMessages.en, vars?: Record<string, string | number>) => translate(parcelMessages, key, vars);

/** A refusal only a parcel's command gets, in the dashboard's own words. */
export function parcelRefusal(error: unknown): string | null {
  const details = readAdminApiError(error)?.details as { reason?: unknown; quantity?: unknown; requestedAt?: unknown } | undefined;
  if (details?.reason === "courier_report_changed") return msg("error.courierReportChanged");
  if (details?.reason === "records_refuse") return msg("error.recordsRefuse");
  if (details?.reason === "parcel_taken_in") return msg("error.parcelTakenIn");
  if (details?.reason === "open_return" && typeof details.requestedAt === "string") {
    return msg("error.openReturn", { count: Number(details.quantity), date: formatDateTime(new Date(details.requestedAt), { dateStyle: "medium" }) });
  }
  return null;
}

/** Takes a parcel back into the shop, whole and good unless `lines` say otherwise, or to send it to the same customer again. */
export const useParcelBack = () => useOrderCommand({
  subject: ({ shipmentId }) => shipmentId, failure: "banner", explainConflict: true, stock: true, refusal: async () => parcelRefusal,
  mutationFn: ({ orderId, shipmentId, lines, sendAgain }: { orderId: string; shipmentId: string } & Pick<ApiBody<typeof postApiV1AdminOrdersByIdShipmentsByShipmentIdBack>, "lines" | "sendAgain">) =>
    apiData(postApiV1AdminOrdersByIdShipmentsByShipmentIdBack({ path: { id: orderId, shipmentId }, body: { ...(lines ? { lines } : {}), ...(sendAgain ? { sendAgain } : {}) } })),
  onSuccess: ({ outcome, ended, restockedQuantity }, { sendAgain, lines }) => {
    if (outcome === "taken" && sendAgain) toast.success(msg("toast.parcelAgain"));
    else if (outcome === "taken" && lines?.every((line) => line.quantity === 0)) toast.success(msg("toast.parcelNothingBack"));
    else if (outcome === "taken") toast.success(msg("toast.parcelBack", { count: restockedQuantity }));
    // Two people at once: both read the end that won.
    else if (ended) toast.info(msg(ended.by ? `toast.parcelEnded.${ended.as}` : `toast.parcelEnded.${ended.as}.nobody`, { name: ended.by ?? "", time: formatDateTime(new Date(ended.at), { dateStyle: "medium", timeStyle: "short" }) }));
    else toast.info(msg("toast.parcelBackAlready"));
  },
});

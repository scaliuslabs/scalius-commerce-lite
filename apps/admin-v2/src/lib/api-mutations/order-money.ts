// What the Payment card's own dialogs save (money received by hand, chargebacks, payment issues): with those dialogs, so the order list doesn't download it.
import { useQueryClient } from "@tanstack/react-query";
import {
  postApiV1AdminOrdersByIdDisputesByDisputeIdOutcome,
  postApiV1AdminOrdersByIdPaymentIssuesByIssueIdSettle,
  postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes,
  postApiV1AdminResourcesOrdersByIdPayments,
} from "@scalius/api-client/sdk";
import { apiData, type ApiBody } from "../api";
import { queryKeys } from "../query-keys";
import { useOrderCommand } from "./orders";

type OrderRef = { orderId: string };

/**
 * Money received against an invoice (net terms): a retry after a lost
 * answer records nothing twice.
 */
export const useRecordOrderPayment = () => useOrderCommand({
  done: "toast.paymentRecorded", failure: "dialog", explainConflict: true,
  mutationFn: ({ orderId, ...body }: OrderRef & ApiBody<typeof postApiV1AdminResourcesOrdersByIdPayments>, requestKey: string) =>
    apiData(postApiV1AdminResourcesOrdersByIdPayments({ path: { id: orderId }, headers: { "idempotency-key": requestKey }, body })),
});

function useReloadHomeDisputes() {
  const queryClient = useQueryClient();
  return () => void queryClient.invalidateQueries({ queryKey: [...queryKeys.dashboard.all, "home", "orders"] });
}

/**
 * A chargeback recorded by hand on a payment whose gateway reports none: a
 * retry records nothing twice.
 */
export const useRecordOrderDispute = () => useOrderCommand({
  subject: ({ paymentId }) => paymentId,
  done: "toast.disputeRecorded", failure: "dialog", explainConflict: true, onSuccess: useReloadHomeDisputes(),
  mutationFn: ({ orderId, paymentId, ...body }: OrderRef & { paymentId: string } &
    ApiBody<typeof postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes>, requestKey: string) =>
    apiData(postApiV1AdminOrdersByIdPaymentsByPaymentIdDisputes({ path: { id: orderId, paymentId }, headers: { "idempotency-key": requestKey }, body })),
});

/** The outcome of a chargeback recorded by hand: won gives the money back to the order, lost keeps it taken. */
export const useResolveOrderDispute = () => useOrderCommand({
  done: (_result, { outcome }) => (outcome === "won" ? "toast.disputeWon" : "toast.disputeLost"),
  failure: "banner", onSuccess: useReloadHomeDisputes(),
  mutationFn: ({ orderId, disputeId, outcome }: OrderRef & { disputeId: string; outcome: "won" | "lost" }) =>
    apiData(postApiV1AdminOrdersByIdDisputesByDisputeIdOutcome({ path: { id: orderId, disputeId }, body: { outcome } })),
});

/** Staff checked a payment update the store could not apply with its provider: it stops asking for them. */
export const useSettlePaymentIssue = () => useOrderCommand({
  subject: ({ issueId }) => issueId, done: "toast.paymentIssueSettled", failure: "dialog",
  mutationFn: ({ orderId, issueId, reason }: OrderRef & { issueId: string; reason: string }) =>
    apiData(postApiV1AdminOrdersByIdPaymentIssuesByIssueIdSettle({ path: { id: orderId, issueId }, body: { reason } })),
});

// Barrel exports for the payments module. Gateway adapters live in
// ./gateways (port.ts, one file per built-in provider, registry.ts).
export * from "./browser";
export * from "./gateways/port";
export * from "./gateways/correlation";
export * from "./payable-order";
export * from "./payment-state";
export * from "./session-lifecycle";
export {
  heldUntilOf,
  isSetAside,
  beyondForLateMoney,
  lateBesideSql,
  lateMoneyLeftSql,
  lateMoneyUsedStatement,
  lateMoneyToReturnSql,
  lateRefundMarkedSql,
  lateMoneyOnItsWay,
  lateReturnDueSql,
  latePaymentOf,
  listLateMoney,
  setAsideHeldSql,
  setAsideRowSql,
  type LateMoney,
} from "./late-mark";
export { dueHoldReleases, heldPaymentIdSql, letHoldGoStatements, paymentHeldSql } from "./held-payment";
export * from "./late-payment";
export * from "./refund-replaced";
export { prepareMoneyAskedAgain, type MoneyAskedAgain } from "./money-asked-again";
export { chargesAskedAgainStatement } from "./refund-charges";
export { giftCardsTakenBack } from "./refund-gift-card-clawback";
export * from "./webhook-events";
export {
  disputesAwaitingResponse,
  disputesAwaitingResponseQueries,
  applyProviderDispute,
  DISPUTE_FUNDS,
  DISPUTE_STATUSES,
  DISPUTE_MACHINE,
  DISPUTE_TRANSITIONS,
  disputedOrderIds,
  DisputeWaitsForRefundError,
  isDisputeWaitingForRefundError,
  handDisputablePayments,
  orderPaymentHeldSql,
  parkedDisputeOnPaymentsSql,
  REFUND_IN_FLIGHT_PARKED_PAYMENT_EVENT,
  listOrderDisputes,
  listOrderDisputesQuery,
  presentOrderDisputeRows,
  OPEN_DISPUTE_STATUSES,
  orderDisputeLedgerRead,
  PAYMENT_DISPUTED_NOTIFICATION,
  PAYMENT_DISPUTED_REASON,
  PAYMENT_LOST_TO_DISPUTE_REASON,
  providerReportsDisputes,
  readDisputesAwaitingResponse,
  recordDisputeByHand,
  resolveDisputeByHand,
  type ApplyDisputeResult,
  type DisputeFunds,
  type DisputeStatus,
  type OrderDisputeView,
  type ProviderDisputeOutcome,
  type RecordDisputeByHandInput,
} from "./disputes";

export type { PaymentType, PaymentResult, ProcessPaymentParams } from "./types";
export type {
  GatewayCheckoutFlow,
  GatewayReadiness,
  PaymentEvent,
  PaymentGateway,
} from "./gateways/port";
export {
  BUILT_IN_PAYMENT_GATEWAY_IDS,
  BUILT_IN_PAYMENT_PROVIDERS,
  CASH_ON_DELIVERY_AMOUNT_REASON,
  COD_PAYMENT_METHOD,
  createPaymentProviders,
  isAppPaymentMethod,
  isManualSettlementMethod,
  isOnlinePaymentMethod,
  isOrderPaymentMethod,
  isPaymentMethodId,
  NET_TERMS_LABEL,
  NET_TERMS_PAYMENT_METHOD,
  onlinePaymentMethodCondition,
  paymentMethodLabel,
  RECORDED_PAYMENT_LABEL,
  RECORDED_PAYMENT_METHOD,
  paymentProvidersFor,
} from "./gateways/registry";
export type { PaymentProviders, PaymentProvidersSource } from "./gateways/registry";

export { askStripeAboutKeys, checkStripeKeys } from "./gateways/stripe";

// --- Gateway settings ---
export {
  getStripeSettings,
  getActivePaymentMethods,
  getCheckoutPaymentRules,
} from "./gateway-settings";
export type {
  StripeSettings,
  PaymentMethodsConfig,
} from "./gateway-settings";

export { assertCodMove, codMoveStatement, recordCODFailure } from "./cod";
export { prepareCODCollection, isCODCollectionConflictError, type PreparedCODCollection } from "./cod";
export { prepareOrderPayment, recordOrderPayment, type RecordedPaymentLine, type RecordOrderPaymentInput, type RecordOrderPaymentResult } from "./recorded-payment";

// --- Payment processing ---
export { processPaymentConfirmed, processPaymentFailed, type PaymentFailureEvent } from "./process-payment";
export {
  assertOrderPaymentCurrency,
  createOrderCurrencySnapshot,
  resolveOrderCurrencySnapshot,
} from "./order-currency";
export type {
  OrderCurrencySnapshot,
  OrderCurrencySnapshotSource,
} from "./order-currency";

// --- Saved payment methods, off-session charges, authorizations ---
export { processPaymentAuthorized, releaseAuthorization } from "./process-payment";
export {
  buildSavedPaymentMethodUpsert,
  CUSTOMER_PAYMENT_METHODS_LIST_LIMIT,
  detachSavedPaymentMethod,
  SavedMethodDetachError,
  listCustomerPaymentMethods,
  readKeptMethodTerms,
  readSavedPaymentMethodOwner,
  removeCustomerPaymentMethod,
  savedMethodVisibleTo,
  type CustomerPaymentMethodView,
  type KeptMethodTerms,
  type SavedMethodActor,
  type SavedPaymentMethodOwner,
} from "./saved-payment-methods";
export {
  captureAuthorizedPayment,
  prepareAuthorizationCommand,
  prepareSavedMethodCharge,
  chargeSavedPaymentMethod,
  duePaymentCommandProbes,
  listDuePaymentCommands,
  reconcilePaymentCommand,
  voidAuthorizedPayment,
  type AppliedPaymentEventStatus,
  type ApplyProviderPaymentEvent,
  type ChargeSavedPaymentMethodInput,
  type PaymentCommandActor,
  type PaymentCommandDeps,
  type PaymentCommandSweepOutcome,
  type SavedMethodPaymentOutcome,
} from "./saved-method-charges";
export { COMMAND_EXPIRY_SECONDS, convergePaymentCommands } from "./command-attempts";

// --- Provider review (a payment its provider flagged) ---
export { paymentReviewFromMetadata, paymentReviewHoldReason } from "./payment-review";

// --- Refund service ---
export { finalizeAcceptedRefundAttemptIds, listRefundSources, namedUnitsAfterRefund, prepareRefund, previewGiftCardRefundLimitMinor, processRefund, STORE_CREDIT_NEEDS_STAFF_REASON, type RefundPlan } from "./refund-service";
export type {
  FinalizeAcceptedRefundAttemptsResult,
  RefundCaller,
  RefundLineInput,
  RefundNotificationFact,
  RefundRequest,
  RefundResult as RefundServiceResult,
  RefundSource,
} from "./refund-service";
export {
  applyProviderRefundChanges,
  listObservedRefunds,
  isRefundChangeWaitingForRefundError,
  RefundChangeWaitsForRefundError,
  reconcileDueRefundAttempts,
  reconcileExternalRefundWebhooks,
  verifyObservedRefund,
  LOCAL_REFUND_IN_PROGRESS_REASON,
  readRefundAttemptForOrder,
  reconcileRefundAttemptForOrder,
  reconcileRefundAttemptById,
} from "./refund-reconciliation";
export type {
  ExternalRefundWebhookReconciliationOptions,
  ExternalRefundWebhookReconciliationResult,
  ManualRefundAttemptReconciliationReason,
  ManualRefundAttemptReconciliationResult,
  RefundReconciliationOptions,
  RefundReconciliationResult,
} from "./refund-reconciliation";
export {
  formatRefundAttemptForVisibility,
  listOrderRefundAttempts,
  summarizeActiveRefundOperation,
} from "./refund-attempt-visibility";
export type { BuyerRefund, RefundAttemptVisibilityRow } from "./refund-attempt-visibility";

// --- Public payment session attempts ---
export {
  buildPaymentSessionAttemptIdentity,
  currentPaymentSessionSlot,
  claimPaymentSessionAttempt,
  PaymentClaimLostError,
  authorizePaymentSessionDispatch,
  hasStartedPaymentSession,
  listOrderPaymentSessionAttempts,
  markPaymentSessionAttemptCreated,
  markPaymentSessionAttemptFailed,
} from "./payment-session-attempts";
export type {
  AdminPaymentSessionAttemptView,
  PaymentSessionAttemptIdentity,
  ClaimPaymentSessionAttemptInput,
  ClaimedPaymentSessionAttempt,
  PaymentSessionAttemptClaimResult,
} from "./payment-session-attempts";
export { PartialRefundProcessedError } from "./refund-service";
export {
  getPaymentGatewaySettingsSnapshot,
  getPaymentMethodPreferences,
  getStripeCheckoutReadiness,
  resolveActivePaymentMethodsFromRows,
  resolveAppPaymentUsability,
} from "./gateway-settings";
export type { AppPaymentUsability, GatewaySettingsStoredRow } from "./gateway-settings";
export { COD_COUNTRIES, COD_LABEL, gatewayAmountLimits, getGatewayAmountIssue, publicAmountLimits } from "./gateways/registry";
export { REFUND_OBSERVED_EVENT_TYPE } from "./refund-reconciliation";
export { reconcileHostedPaymentReturn } from "./hosted-payment-return";
export type { HostedPaymentReturnResult } from "./hosted-payment-return";
export type { PaymentSessionAttemptProcessingResult } from "./payment-session-attempts";
export { createCODTrackingInsertValues, onCashOnDeliveryIncrementMinor, validateCODCollectionDetails } from "./cod";
export { listBuyerRefunds, resolveActiveRefundOperationsForOrders, selectActiveRefundAttemptRowsForOrders } from "./refund-attempt-visibility";

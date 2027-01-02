export * from "./browser";
export * from "./documents";
export * from "./channel-settings";
export * from "./web-push";
export { sendOrderNotification, sendOrderNotificationEmail } from "./notifications.service";
export {
  buildNotificationOutboxInsert,
  buildNotificationOutboxInsertWhen,
  claimNotificationOutboxForProcessing,
  holdNotificationOutbox,
  createNotificationOutboxInsertValues,
  listDueNotificationOutbox,
  listEarlierNotifications,
  tryNotificationNow,
  notificationOutboxDueProbes,
  markNotificationOutboxDeadLettered,
  markNotificationOutboxProcessingFailed,
  markNotificationOutboxSent,
  NOTIFICATION_QUEUE,
  parseNotificationPayload,
  recordAndSendNotification,
  sanitizeNotificationData,
  serializeNotificationPayload,
  heldFor,
} from "./notification-outbox";
export type {
  ClaimedNotificationOutbox,
  NotificationData,
  NotificationInput,
  NotificationOutboxStatus,
  NotificationPayload,
  NotificationSender,
  RecordNotificationResult,
} from "./notification-outbox";
export {
  buildClearNotificationProviderBlocksStatements,
  clearNotificationProviderBlocks,
  askAgainAt,
  blockDetailsOf,
  blockOpensAt,
  EMAIL_PAUSE,
  getNotificationProviderBlock,
  markNotificationProviderBlocked,
  notificationProviderPause,
  resumeNotificationProvider,
  takeNotificationProviderBlockNotice,
} from "./notification-provider-health";
export type {
  NotificationProviderBlock,
  NotificationProviderHealthChannel,
} from "./notification-provider-health";
export {
  buildOrderNotificationDeliveryReceiptKey,
  claimOrderNotificationDeliveryReceipt,
  createOrderNotificationDeliveryTarget,
  createProviderClientReference,
  markOrderNotificationDeliveryReceiptAccepted,
  markOrderNotificationDeliveryReceiptFailed,
  markOrderNotificationDeliveryReceiptSkipped,
} from "./order-notification-delivery-receipts";
export {
  buildOrderPaymentReceivedNotificationDedupeKey,
  buildOrderCreatedNotificationDedupeKey,
  orderCreatedNotificationOutboxId,
  orderPaymentReceivedNotificationOutboxId,
  buildOrderNotificationOutboxInsertOnce,
  buildOrderReadyForPickupNotificationDedupeKey,
  buildManualOrderNotificationResendDedupeKey,
  buildOrderNotificationOutboxInsert,
  buildOrderStatusNotificationDedupeKey,
  buildSupportRequestStatusUpdatedNotificationDedupeKey,
  buildSupportRequestSubmittedNotificationDedupeKey,
  createOrderNotificationOutboxInsertValues,
  listOrderNotificationOutboxForOrder,
  recordAndSendOrderNotification,
  resendTerminalOrderNotificationOutboxById,
  retryFailedOrderNotificationOutboxById,
} from "./order-notification-outbox";
export type {
  OrderNotificationDeliveryChannel,
  OrderNotificationDeliveryReceiptClaim,
  OrderNotificationDeliveryReceiptResult,
  OrderNotificationDeliveryReceiptStatus,
  OrderNotificationDeliveryTarget,
  OrderNotificationDeliveryTargetInput,
} from "./order-notification-delivery-receipts";
export type {
  OrderNotificationInput,
  OrderNotificationDeliveryReceiptView,
  OrderNotificationOutboxView,
  OrderNotificationOutboxStatus,
} from "./order-notification-outbox";
export { readEmailSettingsOnce, sendOrderStaffNotifications, sendStaffOrderEmails, type OrderStaffChannelResult } from "./notifications.service";
export { amountToPayText, findOrderMessageContext, type OrderMessageContext } from "./order-email";
// The dispatch kit other senders build on (customer marketing): a delivery
// receipt per recipient and channel, provider pauses, and the result shape.
export {
  buildDispatchResult,
  dispatchWithReceipt,
  maskEmail,
  maskPhone,
  pausedDelivery,
  recordSkippedDelivery,
  type OrderNotificationDispatchResult,
  type WaitsOn,
} from "./notifications.service";
export { buyerLanguage, buyerLocaleSql, latestOrderPresenceSql } from "./buyer-language";
export { buyerMessageScope, buyerStorefrontLink, messageLanguageOf, readOrderMessageScope, readStoreLocales, composeAuthOtpMessage, readLetterhead, readStoreIdentity, readStoreName, readStoreNameAndLanguage, withRunStoreIdentity, type BuyerMessageScope } from "./store-messages";
export { describeNotificationProviderBlock } from "./notification-provider-health";
export {
  getNotificationTemplates,
  getNotificationTemplatesInLanguage,
  getNotificationTemplateView,
  listNotificationTemplateViews,
  saveNotificationTemplate,
  updateNotificationTemplate,
  type NotificationTemplateView,
  type NotificationTemplatesInLanguage,
} from "./notification-templates.service";
export {
  CONVERSATION_SMS_COALESCE_SECONDS,
  renderConversationEmail,
  sendConversationNotification,
  setChannelDelivery,
  REPLY_FAILURES,
  replyFailureCode,
} from "./conversation-notifications";
export type {
  ConversationNotificationClaim,
  ConversationNotificationResult,
} from "./conversation-notifications";
export { sendAdminPush, sendAdminPushNotice, resolveDashboardLink, type AdminPushSpec } from "./notifications.service";
export { EMAIL_ROW_PROBLEMS, EMAIL_ROW_STATES, readEmailStatus, stoppedEmailRowSql, type EmailRowStatus } from "./email-status";
export { sendCodeEmail, sendEmailUnderPause, SenderPaused } from "./email-under-pause";
export { HELD_NOTIFICATION_MAX_DAYS, heldTooLong, recordHeldTooLong, sweepHeldNotifications } from "./held-notifications";
export { sendAdPurchasesHeldNotice, sendOldRateNotice, sendAgentApprovalWaitingNotice, sendAgentRefreshTokenReusedNotice, sendChannelBlockedNotice, sendCodeTemplateRefusedNotice, sendGoodsNotSentNotice, sendPaymentCallbacksRefusedNotice, sendTestEmail, sendUnreadableSettingsNotice, sendWebhookDisabledNotice } from "./system-notices";
export {
  NOTHING_TO_SEND,
  recordNothingToSend,
  sendResolvedNotification,
  sendStaffAlertNotification,
} from "./resolved-notifications";
export type {
  NotificationExtraTemplateData,
  ResolvedNotificationOptions,
  ResolvedNotificationRecipient,
  ResolvedNotificationSend,
} from "./resolved-notifications";

export * from "./staff-alerts.contract";
export {
  recordStaffAlert, readStaffAlerts, readStaffAlertSummary, markStaffAlertRead,
  markAllStaffAlertsRead, clearStaffAlerts, undoStaffAlertsClear, pruneStaffAlerts,
} from "./staff-alerts";

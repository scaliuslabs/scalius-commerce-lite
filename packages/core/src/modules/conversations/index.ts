// Conversations domain: buyer and store threads, messages, image attachments
// and support-request cases on the order thread (Wave A §4), and chat-channel
// threads a messaging app delivers.
export * from "./browser";
export {
  assertBuyerOrderAccess,
  closeBuyerThread,
  createStoreThread,
  decodeConversationCursor,
  encodeConversationCursor,
  sendConversationNotifications,
  getBuyerThread,
  getOrCreateOrderThread,
  getStaffInboxSummary,
  getStaffOrderThread,
  getStaffThread,
  isVerifiedCustomerAccount,
  listBuyerThreads,
  listStaffInbox,
  queryStaffInbox,
  listConversationAssignees,
  replayConversationPost,
  markBuyerRead,
  markStaffRead,
  planConversationAppend,
  postBuyerOrderMessage,
  postConversationMessage,
  postStaffOrderMessage,
  readChannelContact,
  readOrderThread,
  readBuyerInboxCounts,
  readThread,
  resolveBuyerThread,
  updateStaffThread,
  writeStaffThread,
  type ConversationLine,
  type PostMessageInput,
  type PostMessageResult,
  type StaffInboxFilters,
  type ThreadRow,
  CLIENT_MESSAGE_KEY_UNIQUE,
} from "./threads";
export {
  discardStagedConversationAttachment,
  resolveConversationAttachment,
  stageConversationAttachment,
  sweepOrphanConversationAttachments,
  type StagedAttachment,
} from "./attachments";
export {
  createCustomerOrderSupportRequest,
  createReceiptOrderSupportRequest,
  updateAdminOrderSupportRequestStatus,
  type CaseSubmitResult,
} from "./order-cases";

export {
  applyChannelReceipt,
  buyerChatThreads,
  fileSentChannelMessage,
  type BuyerChatThread,
  channelMessageBody,
  findChannelThread,
  receiveChannelMessage,
  storedChannelAttachments,
  type ChannelContact,
  type ChannelReceiveOutcome,
  type ReceiveChannelMessageInput,
} from "./channels";
export {
  CHANNEL_PHOTO_LINK,
  CHANNEL_PHOTO_QUEUE,
  ChannelPhotoError,
  channelPhotoDueProbes,
  keepChannelPhotos,
  readSentChannelPhoto,
  type ChannelPhotoFetcher,
  type ChannelPhotoRequest,
} from "./channel-photos";
export {
  CONVERSATION_PAGE_MAX,
  conversationMessageRepresentations,
  conversationRepresentations,
  listConversationMessageRows,
  listConversationRows,
  readConversationRepresentation,
} from "./representation";

export {
  chosenConversationTopic,
  conversationTopicView,
  getConversationTopicsDocument,
  readConversationTopics,
  saveConversationTopics,
  type ConversationTopicView,
} from "./topics";
export * from "./saved-replies";
export * from "./cart-share";
export { findConversationMessages } from "./search";
export { getConversationContext } from "./context";

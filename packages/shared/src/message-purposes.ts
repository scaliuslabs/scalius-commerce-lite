/**
 * What an email or SMS of the store is for. Whoever sends one says it:
 * marketing goes through a service of its own, a code or password link waits
 * for nobody, and the sender is told it.
 *  - `code`: sign-in codes and password resets;
 *  - `order`: an order and what belongs to it: payment, delivery, return, gift card, review request;
 *  - `staff`: to the team: invitations and notices;
 *  - `service`: any other message a person needs: the answer to what they wrote, their account, an app's;
 *  - `marketing`: what goes only to people who agreed to get it.
 */
export const MESSAGE_PURPOSES = ["code", "order", "staff", "service", "marketing"] as const;
export type MessagePurpose = (typeof MESSAGE_PURPOSES)[number];

/** The two choices a merchant makes, for email and for SMS: who sends the store's own messages, and who its marketing. */
export const MESSAGE_ROWS = ["store", "marketing"] as const;
export type MessageRowId = (typeof MESSAGE_ROWS)[number];
export const messageRowOf = (purpose: MessagePurpose): MessageRowId => (purpose === "marketing" ? "marketing" : "store");

/** Who set an email off: somebody on the storefront or at a sign-in page, the staff (or a rule they set), or an app. */
export type EmailStarter = "visitor" | "staff" | "app";

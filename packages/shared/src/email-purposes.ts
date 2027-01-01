/**
 * What an email of the store is for. Whoever sends one says it: the merchant
 * may give a kind a sender of its own, and the sender a deployment brings is
 * told it and may take none of a kind.
 *  - `code`: sign-in codes and password resets;
 *  - `order`: an order and what belongs to it: payment, delivery, return, gift card, review request;
 *  - `staff`: to the team: invitations and notices;
 *  - `service`: any other message a person needs: the answer to what they wrote, their account, an app's;
 *  - `marketing`: what goes only to people who agreed to get it.
 */
export const EMAIL_PURPOSES = ["code", "order", "staff", "service", "marketing"] as const;
export type EmailPurpose = (typeof EMAIL_PURPOSES)[number];

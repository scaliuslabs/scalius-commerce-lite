// src/modules/customers/otp-transport.ts
// The OTP delivery reference the API sends after the response
// (apps/api/src/background/otp.ts). It carries opaque challenge/delivery
// references only: the recipient, the name, the method and the expiry are
// read from the challenge row and the code is derived at send time, so none
// of them is ever handed around in memory or logged.
import type { CustomerAuthOtpChannel } from "@scalius/shared/customer-auth-policy";

export interface OtpDelivery {
  purpose: string;
  challengeKey: string;
  deliveryKey: string;
  /** Only for the receipt of a challenge that cannot be read any more. */
  channel: CustomerAuthOtpChannel;
  /**
   * The storefront presence the buyer asked from (`bn`): the code speaks its
   * language. Absent at the root; an order's code falls back to the order's.
   */
  presence?: string | null;
  /**
   * A phone change's new number, masked to its last three digits (`022`): the
   * change's code and its notice name it, so its owner can tell what a code
   * is for. Never the number itself.
   */
  maskedPhone?: string;
  /** A code sent before still stands beside this one until it went out (./standing-code.ts). */
  replaces?: boolean;
  /**
   * The store's hourly ceiling is full, so this code is not counted, and its
   * answer may not say how it went: others get that answer and no code.
   */
  ceilingFull?: boolean;
}

/** One reference-only OTP delivery for a challenge on one channel. */
export function buildOtpDelivery(input: {
  channel: CustomerAuthOtpChannel;
  purpose: string;
  challengeKey: string;
  deliveryKey: string;
  maskedPhone?: string;
  replaces?: boolean;
  ceilingFull?: boolean;
}): OtpDelivery {
  return {
    purpose: input.purpose,
    challengeKey: input.challengeKey,
    deliveryKey: input.deliveryKey,
    channel: input.channel,
    ...(input.maskedPhone ? { maskedPhone: input.maskedPhone } : {}),
    ...(input.replaces ? { replaces: true } : {}),
    ...(input.ceilingFull ? { ceilingFull: true } : {}),
  };
}

import { readAdminApiError } from "~/lib/admin-api-error";
import { serviceRefusal } from "./api-refusals";
import { defineMessages, translate } from "./index";

/** What became of a service that did not accept its keys when its app started or its keys were saved. */
export const serviceAnswerMessages = defineMessages({
  en: {
    refused: "{name} did not accept its keys: {reason}",
    refusedNoReason: "{name} did not accept its keys.",
    silent: "{name} did not answer.",
    silentRetry: "{name} did not answer. Try again in a minute.",
    off_payment: "It is not at checkout now. Turn it on for buyers on the app's page.",
    off_sender: "Nothing is sent through it now. Turn it on for buyers on the app's page.",
    off_choice: "Nothing is sent through it now. When it works again, choose it in Settings → Notifications.",
    codes_sms: "Until then buyers can't sign in with a code by SMS.",
    codes_email: "Until then buyers can't sign in with a code by e-mail.",
    codes_messaging: "Until then buyers can't sign in with a code on WhatsApp.",
    replaced: "{standIn} sends in its place. You can turn it on again on the app's page.",
    included: "The sender that comes with this store",
    accepted_before: "It stays on, because it accepted these keys before.",
    only_code_sender: "It stays on, because nothing else sends the codes your buyers sign in with. Codes don't arrive until it answers: test it again in a minute.",
  },
  bn: {
    refused: "{name} এর কী গ্রহণ করেনি: {reason}",
    refusedNoReason: "{name} এর কী গ্রহণ করেনি।",
    silent: "{name} উত্তর দেয়নি।",
    silentRetry: "{name} উত্তর দেয়নি। এক মিনিট পর আবার চেষ্টা করুন।",
    off_payment: "এটি এখন চেকআউটে নেই। অ্যাপের পেজে গিয়ে কাস্টমারদের জন্য চালু করুন।",
    off_sender: "এটি দিয়ে এখন কিছু পাঠানো হচ্ছে না। অ্যাপের পেজে গিয়ে কাস্টমারদের জন্য চালু করুন।",
    off_choice: "এটি দিয়ে এখন কিছু পাঠানো হচ্ছে না। আবার কাজ করলে সেটিংস → নোটিফিকেশন থেকে বেছে নিন।",
    codes_sms: "ততক্ষণ কাস্টমাররা এসএমএস কোড দিয়ে সাইন ইন করতে পারবেন না।",
    codes_email: "ততক্ষণ কাস্টমাররা ই-মেইল কোড দিয়ে সাইন ইন করতে পারবেন না।",
    codes_messaging: "ততক্ষণ কাস্টমাররা হোয়াটসঅ্যাপ কোড দিয়ে সাইন ইন করতে পারবেন না।",
    included: "এই স্টোরের সাথে থাকা প্রেরক",
    replaced: "এর জায়গায় {standIn} পাঠাচ্ছে। অ্যাপের পেজ থেকে এটি আবার চালু করতে পারবেন।",
    accepted_before: "এটি চালু থাকছে, কারণ এই কীগুলো এটি আগে গ্রহণ করেছিল।",
    only_code_sender: "এটি চালু থাকছে, কারণ কাস্টমারদের সাইন ইন কোড পাঠানোর আর কিছু নেই। এটি উত্তর না দেওয়া পর্যন্ত কোড পৌঁছাবে না: এক মিনিট পর আবার পরীক্ষা করুন।",
  },
});

/** As the API answers it (`services` of an app that starts, updates or saves its keys). */
export interface ServiceAnswer {
  name: string;
  kind: "payment" | "sms" | "email" | "messaging";
  silent: boolean;
  reason: string;
  state: "off" | "replaced" | "accepted_before" | "only_code_sender";
  standIn: string | null;
  signInCodes: boolean;
}

export function serviceAnswerText(answer: ServiceAnswer): string {
  const { name, kind, silent, reason, state, standIn } = answer;
  const say = (key: keyof typeof serviceAnswerMessages.en, params?: Record<string, string>) => translate(serviceAnswerMessages, key, params);
  const why = silent ? say("silent", { name }) : reason ? say("refused", { name, reason }) : say("refusedNoReason", { name });
  if (state === "replaced") return `${why} ${say("replaced", { standIn: standIn === "included" ? say("included") : standIn ?? "" })}`;
  if (state !== "off") return `${why} ${say(state)}`;
  if (kind === "payment") return `${why} ${say("off_payment")}`;
  // An SMS or email service may have sent the marketing alone: the page with both choices, never the one press that makes it the store's.
  return [why, say(kind === "messaging" ? "off_sender" : "off_choice"), ...(answer.signInCodes ? [say(`codes_${kind}`)] : [])].join(" ");
}

/** Why a service could not be turned on, in its own words; null when it was not the service that refused. */
export function turnOnRefusalText(error: unknown, name: string): string | null {
  const api = readAdminApiError(error);
  const refusal = serviceRefusal(api?.code, api?.details);
  if (!refusal) return null;
  return refusal.params.reason ? translate(serviceAnswerMessages, "refused", { name, reason: refusal.params.reason }) : translate(serviceAnswerMessages, "silentRetry", { name });
}

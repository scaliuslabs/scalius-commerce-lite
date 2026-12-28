import { skusWithoutCustomsFacts, type OrderRunRefusal } from "@scalius/shared/bulk-order-refusals";
import { defineMessages, translate } from "./index";

type Words = Record<Exclude<OrderRunRefusal, "failed">, string> & { failed: string; failedPlain: string };

/**
 * Why an order can't be confirmed, sent or booked with a courier, by the
 * server's code: the list's bulk runs, one booking and an order's locked
 * actions all say it in these words. A code without words in either language
 * does not compile. `{reason}` is the courier's own sentence, or the SKUs that lack customs facts.
 */
export const orderRunRefusalMessages = defineMessages({
  en: {
    refund_in_progress: "Finish the refund in progress first.",
    courier_check: "Check the courier booking on the order first.",
    payment_in_progress: "Online payment is still starting. Try again in a minute.",
    on_hold: "An app is holding it for review. Release the hold first.",
    cancel_requested: "The customer asked to cancel it. Open the order to answer, or to go on anyway.",
    order_changed: "The order changed meanwhile. Look at it, then try again.",
    order_gone: "This order no longer exists.",
    order_closed: "The order is cancelled, returned or refunded.",
    not_new: "Only new orders can be confirmed.",
    not_confirmed: "Confirm the order first.",
    already_sent: "The order was already sent.",
    nothing_to_ship: "Nothing is left to ship: it was sent or refunded, or it needs no courier.",
    money_due: "It isn't paid, and the courier can't collect the money. Get it paid first, or open the order to send it anyway.",
    stock_short: "The location it ships from doesn't have enough stock.",
    courier_not_ready: "The courier isn't ready. Finish its setup in Settings → Shipping.",
    courier_options: "The courier doesn't offer one of the options chosen for this booking.",
    courier_country: "The courier doesn't deliver to this country.",
    courier_places: "The address has no city or area this courier knows. Open the order and choose them again.",
    courier_customs: "This parcel leaves the country and customs needs more. On these products open Shipping abroad and fill in what is empty, their weight too: {reason}",
    courier_refused: "The courier refused it: {reason}",
    courier_busy: "The courier can't take bookings right now. Try again in a minute.",
    courier_no_answer: "The courier didn't answer. Check on the order whether it was booked before you book again.",
    booking_to_finish: "The courier booked it, but the order isn't marked sent yet. Open the order to finish it.",
    failed: "It didn't go through: {reason}",
    failedPlain: "It didn't go through. Try again.",
  } satisfies Words,
  bn: {
    refund_in_progress: "আগে চলমান রিফান্ডটি শেষ করুন।",
    courier_check: "আগে অর্ডারে কুরিয়ার বুকিংটি দেখে নিন।",
    payment_in_progress: "অনলাইন পেমেন্ট এখনো শুরু হচ্ছে। এক মিনিট পর চেষ্টা করুন।",
    on_hold: "একটি অ্যাপ রিভিউর জন্য এটি আটকে রেখেছে। আগে হোল্ড ছেড়ে দিন।",
    cancel_requested: "কাস্টমার এটি বাতিল করতে চেয়েছেন। উত্তর দিতে, বা তবুও এগোতে অর্ডারটি খুলুন।",
    order_changed: "এর মধ্যে অর্ডারটি বদলে গেছে। একবার দেখে আবার চেষ্টা করুন।",
    order_gone: "এই অর্ডারটি আর নেই।",
    order_closed: "অর্ডারটি বাতিল, ফেরত বা রিফান্ড হয়ে গেছে।",
    not_new: "শুধু নতুন অর্ডার নিশ্চিত করা যায়।",
    not_confirmed: "আগে অর্ডারটি নিশ্চিত করুন।",
    already_sent: "অর্ডারটি আগেই পাঠানো হয়েছে।",
    nothing_to_ship: "পাঠানোর মতো কিছু বাকি নেই: পাঠানো বা রিফান্ড হয়ে গেছে, কিংবা কুরিয়ার লাগে না।",
    money_due: "টাকা পরিশোধ হয়নি, আর কুরিয়ার এই টাকা তুলতে পারবে না। আগে টাকা নিন, অথবা অর্ডারটি খুলে এভাবেই পাঠান।",
    stock_short: "যে লোকেশন থেকে যাবে সেখানে যথেষ্ট স্টক নেই।",
    courier_not_ready: "কুরিয়ারটি এখনো প্রস্তুত নয়। সেটিংস → শিপিং থেকে সেটআপ শেষ করুন।",
    courier_options: "এই বুকিংয়ে বেছে নেওয়া একটি অপশন কুরিয়ারটি দেয় না।",
    courier_country: "কুরিয়ারটি এই দেশে ডেলিভারি দেয় না।",
    courier_places: "ঠিকানার শহর বা এলাকা কুরিয়ারটি চেনে না। অর্ডারটি খুলে আবার বেছে দিন।",
    courier_customs: "পার্সেলটি দেশের বাইরে যাবে, কাস্টমসের আরও তথ্য লাগবে। এই পণ্যগুলোর “বিদেশে পাঠানো” অংশটি খুলে খালি ঘর পূরণ করুন, ওজনও দিন: {reason}",
    courier_refused: "কুরিয়ার নেয়নি: {reason}",
    courier_busy: "কুরিয়ার এই মুহূর্তে বুকিং নিতে পারছে না। এক মিনিট পর আবার চেষ্টা করুন।",
    courier_no_answer: "কুরিয়ার উত্তর দেয়নি। আবার বুক করার আগে অর্ডারে দেখে নিন বুকিং হয়েছে কি না।",
    booking_to_finish: "কুরিয়ার বুক হয়েছে, কিন্তু অর্ডারটি এখনো পাঠানো বলে লেখা হয়নি। অর্ডারটি খুলে শেষ করুন।",
    failed: "কাজটি হয়নি: {reason}",
    failedPlain: "কাজটি হয়নি। আবার চেষ্টা করুন।",
  } satisfies Words,
});

/** The refusal in the dashboard's language; the server's sentence only where the code can't say it. */
export function orderRunRefusalText(code: OrderRunRefusal, sentence: string | null | undefined): string {
  const said = code === "courier_customs" && sentence ? skusWithoutCustomsFacts(sentence) : sentence;
  const reason = said?.replace(/\s+/g, " ").trim().slice(0, 160) ?? "";
  if ((code === "failed" || code === "courier_refused") && !reason) return translate(orderRunRefusalMessages, "failedPlain");
  return translate(orderRunRefusalMessages, code, { reason });
}

// The words of a product's date input: what is wrong with a chosen day, and the
// name of its time control. The merchant's own words are the input's label and help.
import type { DateInputProblem } from "@scalius/shared/line-date-input";
import { dateInputDayText } from "@scalius/shared/line-date-answer";
import { checkoutText } from "./checkout-text";
import { storefrontLanguage, type StorefrontLanguage } from "./storefront-language";
import { pageLanguage, storeRegion } from "./store-time-zone";

type DateInputWords = Record<Exclude<DateInputProblem["kind"], "invalid"> | "time" | "unavailable", string>;

const WORDS: Record<StorefrontLanguage, DateInputWords> = {
  en: {
    time: "Time",
    too_early: "This is too soon now. The first possible day is {day}.",
    too_late: "Choose a day up to {day}.",
    closed_day: "We are closed on this weekday. Choose another day.",
    time_required: "Choose a time.",
    time_unavailable: "Choose one of the times offered.",
    unavailable: "The date you chose is no longer possible. Choose another.",
  },
  bn: {
    time: "সময়",
    too_early: "এটি এখন খুব কাছের সময়। সবচেয়ে আগের সম্ভব দিন {day}।",
    too_late: "{day} পর্যন্ত একটি দিন বেছে নিন।",
    closed_day: "সপ্তাহের এই দিনে আমরা বন্ধ। অন্য দিন বেছে নিন।",
    time_required: "একটি সময় বেছে নিন।",
    time_unavailable: "দেওয়া সময়গুলো থেকে একটি বেছে নিন।",
    unavailable: "আপনার বেছে নেওয়া তারিখটি আর সম্ভব নয়। অন্য তারিখ বেছে নিন।",
  },
};

export const dateInputWords = (language: string = pageLanguage()): DateInputWords => WORDS[storefrontLanguage(language)];

/** Why the chosen day or time can't be had, for the message under the field. */
export function dateProblemText(problem: DateInputProblem, language: string = pageLanguage()): string {
  const day = "day" in problem ? dateInputDayText(problem.day, { language, region: storeRegion() }) : "";
  return checkoutText(dateInputWords(language)[problem.kind === "invalid" ? "unavailable" : problem.kind], { day });
}

// What a buyer is told when the files of a form on an app's page could not be
// kept. The store sends them back to the form's page with the reason in the
// address, so it is said without JavaScript too; with it, the forms enhancer
// says it in place. Apart from page-files.ts, so a page that only says why
// loads no limits. Part of the versioned plugin API.
import type { AppSentence } from "./reader-text";

/** The query name a buyer comes back to the form's page with when its files could not be kept. */
export const PAGE_FILE_PROBLEM_PARAM = "file_problem";

/** Why, by the refusal's code, in words for whoever sent the form. */
const PROBLEMS = {
  payload_too_large: { en: "Your files are too large to send together. Send fewer files, or smaller ones.", bn: "ফাইলগুলো একসঙ্গে পাঠানোর জন্য অনেক বড়। কম ফাইল বা ছোট ফাইল পাঠান।" },
  upload_too_large: { en: "This file is too large. Choose a smaller one.", bn: "ফাইলটি অনেক বড়। ছোট একটি ফাইল বেছে নিন।" },
  upload_type_not_accepted: { en: "This kind of file is not accepted here. Choose another one.", bn: "এই ধরনের ফাইল এখানে নেওয়া হয় না। অন্য একটি ফাইল বেছে নিন।" },
  upload_too_many: { en: "You chose too many files. Send fewer.", bn: "আপনি বেশি ফাইল বেছে নিয়েছেন। কম ফাইল পাঠান।" },
  request_timeout: { en: "Your files took too long to arrive. Try again with a better connection, or a smaller file.", bn: "ফাইল পৌঁছাতে বেশি সময় লেগেছে। ভালো সংযোগে আবার চেষ্টা করুন, অথবা ছোট ফাইল পাঠান।" },
  uploads_pending: { en: "You have sent as many files as fit for now. Try again later.", bn: "এখন যত ফাইল পাঠানো যায়, আপনি পাঠিয়ে ফেলেছেন। পরে আবার চেষ্টা করুন।" },
  uploads_full: { en: "The shop cannot take more files right now. Please contact the shop.", bn: "দোকানটি এখন আর ফাইল নিতে পারছে না। দোকানের সঙ্গে যোগাযোগ করুন।" },
  rate_limited: { en: "You are sending too quickly. Wait a minute and try again.", bn: "আপনি খুব দ্রুত পাঠাচ্ছেন। এক মিনিট পরে আবার চেষ্টা করুন।" },
} as const satisfies Record<string, AppSentence>;

/**
 * What to tell a buyer whose form's files the store could not keep, from the
 * `file_problem` their form's page is opened with again; null for anything
 * else, so it can be handed whatever the address says:
 *
 *   const problem = pageFileProblem(props.problem);
 *   {problem ? <p role="alert">{t(context, problem)}</p> : null}
 */
export function pageFileProblem(code: string | null | undefined): AppSentence | null {
  return code && Object.prototype.hasOwnProperty.call(PROBLEMS, code) ? PROBLEMS[code as keyof typeof PROBLEMS] : null;
}

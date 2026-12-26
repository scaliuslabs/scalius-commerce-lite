import { defineMessages } from "./index";

/** There is nothing to show here: a record or page that is gone, or one this person may not open (states/NotFound.tsx). */
export const noPageMessages = defineMessages({
  en: {
    recordNotFound: "This {noun} doesn't exist or was deleted",
    recordNotFoundBody: "Check the link, or find it in the list.",
    backTo: "Back to {list}",
    pageNotFound: "There's no page at this address",
    pageNotFoundBody: "Check the address and try again, or go back to Home.",
    goHome: "Go to Home",
    noPermissionTitle: "You don't have access to this page",
    noPermissionArea: "You don't have access to {area}",
    askOwnerAccess: "Ask the store owner to give you access.",
    askNamedAccess: "Ask {name} to give you access.",
    ownerOnlyTitle: "Only the store owner can do this",
    ownerOnlyBody: "Connecting a developer tool or AI assistant, and approving the changes it asks for, is the store owner's alone. No role or permission gives it to other staff, so ask the store owner to do it.",
    ownerOnlyNamed: "Connecting a developer tool or AI assistant, and approving the changes it asks for, is the store owner's alone. No role or permission gives it to other staff, so ask {name}, the store owner, to do it.",
    noAccessBody: "Your account has no permissions in this store yet. Ask the store owner to give you a role.",
    signOut: "Sign out",
  },
  bn: {
    recordNotFound: "এই {noun} নেই, বা মুছে ফেলা হয়েছে",
    recordNotFoundBody: "লিংকটি দেখুন, বা তালিকায় খুঁজুন।",
    backTo: "{list} তালিকায় ফিরুন",
    pageNotFound: "এই ঠিকানায় কোনো পেজ নেই",
    pageNotFoundBody: "ঠিকানাটি দেখে আবার চেষ্টা করুন, অথবা হোমে ফিরে যান।",
    goHome: "হোমে যান",
    noPermissionTitle: "এই পেজ দেখার অনুমতি আপনার নেই",
    noPermissionArea: "{area} দেখার অনুমতি আপনার নেই",
    askOwnerAccess: "অনুমতির জন্য স্টোরের মালিককে বলুন।",
    askNamedAccess: "অনুমতির জন্য {name}-কে বলুন।",
    ownerOnlyTitle: "শুধু স্টোরের মালিক এটি করতে পারেন",
    ownerOnlyBody: "ডেভেলপার টুল বা এআই অ্যাসিস্ট্যান্ট যুক্ত করা এবং এর চাওয়া পরিবর্তন অনুমোদন করা শুধু স্টোরের মালিকের কাজ। কোনো রোল বা অনুমতি অন্য স্টাফকে এটি দেয় না, তাই স্টোরের মালিককে এটি করতে বলুন।",
    ownerOnlyNamed: "ডেভেলপার টুল বা এআই অ্যাসিস্ট্যান্ট যুক্ত করা এবং এর চাওয়া পরিবর্তন অনুমোদন করা শুধু স্টোরের মালিকের কাজ। কোনো রোল বা অনুমতি অন্য স্টাফকে এটি দেয় না, তাই স্টোরের মালিক {name}-কে এটি করতে বলুন।",
    noAccessBody: "এই স্টোরে আপনার অ্যাকাউন্টের এখনো কোনো অনুমতি নেই। স্টোরের মালিককে একটি রোল দিতে বলুন।",
    signOut: "সাইন আউট",
  },
});

import { defineMessages } from "./index";

/** How a sender of the store's email stands, in one word: on the Email page and on the list that leads to it. */
export const emailStateMessages = defineMessages({
  en: {
    "off.store": "Not set up",
    "off.marketing": "Not selected",
    incomplete: "Not finished",
    problem: "Not working",
    untested: "Not tested yet",
    trial: "Trial mode",
    ready: "Ready",
  },
  bn: {
    "off.store": "সেট আপ করা নেই",
    "off.marketing": "বাছা হয়নি",
    incomplete: "শেষ হয়নি",
    problem: "কাজ করছে না",
    untested: "এখনো পরীক্ষা হয়নি",
    trial: "ট্রায়াল মোড",
    ready: "প্রস্তুত",
  },
});

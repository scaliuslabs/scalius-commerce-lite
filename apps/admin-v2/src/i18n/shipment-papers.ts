import { defineMessages } from "./index";

/** What a parcel's card says of a label its courier sent and the store could not keep. */
export const shipmentPaperMessages = defineMessages({
  en: {
    labelMissing: "The parcel is booked, but its label could not be kept here. Get it from {courier}'s own page.",
    courier: "the courier",
  },
  bn: {
    labelMissing: "পার্সেল বুক হয়েছে, কিন্তু এর লেবেল এখানে রাখা যায়নি। {courier}-এর নিজের পেজ থেকে লেবেলটি নিন।",
    courier: "কুরিয়ার",
  },
});

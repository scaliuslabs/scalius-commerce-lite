import { defineMessages } from "./index";

/** The rich-text editor's place until it has loaded, in the first download of every page with one. */
export const richTextLoadingMessages = defineMessages({
  en: {
    loading: "Loading {name}",
    loadFailed: "Editor couldn't load.",
    retry: "Try again",
  },
  bn: {
    loading: "{name} লোড হচ্ছে",
    loadFailed: "এডিটর লোড হয়নি।",
    retry: "আবার চেষ্টা করুন",
  },
});

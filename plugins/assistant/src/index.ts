// AI assistant (`scalius.assistant`): turns on the store's chat, the Scalius
// Chat extension for Chrome (apps/chrome-extension). The app is two things and
// runs no code of its own: the button beside the dashboard's search that opens
// the extension (`admin.storeChat`), and the form for the OpenRouter key its
// chats use. The key is a secret setting; it stays on the server.

import { defineManifest, definePlugin, PLUGIN_API_VERSION } from "@scalius/plugin-sdk";

const REPOSITORY = "https://github.com/scaliuslabs/scalius-commerce-lite";

export const manifest = defineManifest({
  id: "scalius.assistant",
  name: "AI assistant",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Puts a button beside the dashboard's search that opens Scalius Chat, an extension for Chrome where you ask about your store and change it in your own words. Its answers come from your own OpenRouter account. A change that spends money or deletes something still waits for the store owner's approval.",
  author: { name: "Scalius" },
  icon: "assets/icon.svg",
  tagline: "Chat with your store from any page",
  categories: ["operations"],
  support: { url: `${REPOSITORY}/issues` },
  documentationUrl: `${REPOSITORY}/blob/mono-repo/plugins/assistant/README.md`,
  changelogUrl: `${REPOSITORY}/commits/mono-repo/plugins/assistant`,
  allowedHosts: ["openrouter.ai"],
  settings: [
    { key: "openrouter_key", label: "OpenRouter API key", type: "secret", required: true, help: "Make one at openrouter.ai, under Keys. Every answer is charged to that account, so give the key a spending limit there." },
  ],
  admin: { storeChat: { openrouterKey: "openrouter_key" } },
  translations: {
    bn: {
      name: "এআই সহকারী",
      tagline: "যেকোনো পেজ থেকে আপনার স্টোরের সাথে চ্যাট করুন",
      description: "ড্যাশবোর্ডের সার্চের পাশে একটি বোতাম যোগ করে, যা Scalius Chat খোলে: ক্রোমের একটি এক্সটেনশন, যেখানে নিজের ভাষায় স্টোর নিয়ে প্রশ্ন করা ও পরিবর্তন করা যায়। উত্তর আসে আপনার নিজের OpenRouter অ্যাকাউন্ট থেকে। টাকা খরচ হয় বা কিছু মুছে যায় এমন পরিবর্তন তখনও স্টোরের মালিকের অনুমোদনের অপেক্ষায় থাকে।",
      settings: {
        openrouter_key: { label: "OpenRouter এপিআই কী", help: "openrouter.ai-এর Keys থেকে একটি বানান। প্রতিটি উত্তরের খরচ সেই অ্যাকাউন্ট থেকে কাটে, তাই সেখানে কী-টির খরচের সীমা ঠিক করে দিন।" },
      },
    },
  },
});

export default definePlugin({ manifest });

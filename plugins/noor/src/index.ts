// Noor: a storefront theme as an app. This file is the manifest: what the
// store reads to know the app. The parts it declares are drawn by
// storefront.tsx, styled by storefront.css and moved by src/islands/. A theme
// needs no backend, so it asks for no permission, no storage and no network.
import { defineManifest, definePlugin, PLUGIN_API_VERSION } from "@scalius/plugin-sdk";
import { sections } from "./manifest/sections";
import { skins } from "./manifest/skins";
import { pagePresets, templates } from "./manifest/starts";

const SOURCE = "https://github.com/scaliuslabs/scalius-commerce-lite";

export const manifest = defineManifest({
  id: "scalius.noor",
  name: "Noor theme",
  version: "2.1.0",
  apiVersion: PLUGIN_API_VERSION,
  tagline: "An editorial theme with campaign landing pages",
  description: "A calm, editorial look for the whole storefront: header, footer, product card, product page and every homepage section, in English and Bangla. Adds a slideshow, reviews, a video, a photo wall and a one-product campaign page with the store's own order form.",
  author: { name: "Scalius" },
  icon: "assets/icon.svg",
  categories: ["store-design"],
  documentationUrl: `${SOURCE}/tree/mono-repo/plugins/noor#readme`,
  changelogUrl: `${SOURCE}/commits/mono-repo/plugins/noor`,
  support: { url: `${SOURCE}/issues` },
  translations: {
    bn: {
      name: "নূর থিম",
      tagline: "ক্যাম্পেইন ল্যান্ডিং পেজসহ একটি সম্পাদকীয় থিম",
      description: "পুরো স্টোরফ্রন্টের জন্য শান্ত, সম্পাদকীয় সাজ: হেডার, ফুটার, পণ্য কার্ড, পণ্যের পেজ আর হোমপেজের প্রতিটি সেকশন, বাংলা ও ইংরেজিতে। সঙ্গে স্লাইডশো, রিভিউ, ভিডিও, ছবির দেয়াল আর স্টোরের নিজের অর্ডার ফর্মসহ এক পণ্যের ক্যাম্পেইন পেজ।",
    },
  },
  storefront: {
    sections,
    skins,
    templates,
    pagePresets,
    islands: [
      { name: "header", description: "Marks the header once the page scrolls, turns the announcements and keeps the phone menu's focus." },
      { name: "rail", description: "Previous and next buttons for scrolling rows." },
      { name: "slideshow", description: "Autoplay, arrows, dots and thumbnails for slideshows and photos." },
      { name: "photos", description: "The product's photos: the count, the chosen one first, and the large view." },
      { name: "video", description: "Starts a muted video on screen, when the buyer allows motion." },
      { name: "countdown", description: "Counts down to an offer's end." },
      { name: "landing-link", description: "Points the campaign's order buttons at the order form on the page." },
      { name: "landing-bar", description: "Shows the phone order bar while the order form is off screen." },
    ],
    stylesheet: true,
  },
});

export default definePlugin({ manifest });

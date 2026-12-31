// Showroom: a storefront theme as an app. It is a template (its colours,
// letters and home page) on the store's own parts, eight sections the store
// has no equivalent of, and two skins that add to a section of the store's.
// This file is the manifest: what the store reads to know the app. The parts
// it declares are drawn by storefront.tsx, styled by storefront.css and moved
// by src/islands/. A theme needs no backend, so it asks for no permission, no
// storage and no network.
import { defineManifest, definePlugin, PLUGIN_API_VERSION } from "@scalius/plugin-sdk";
import { sections } from "./manifest/sections";
import { skins } from "./manifest/skins";
import { pagePresets, templates } from "./manifest/starts";

const SOURCE = "https://github.com/scaliuslabs/scalius-commerce-lite";

export const manifest = defineManifest({
  id: "scalius.noor",
  name: "Showroom theme",
  version: "3.0.0",
  apiVersion: PLUGIN_API_VERSION,
  tagline: "For few, dear things, with campaign pages",
  description: "For a shop of few, dear things that a buyer asks about before he buys: large photos on white, a serif, and room for how it is made. Adds a product in the spotlight, points on a photo, numbers beside your story, reviews, a video, a photo wall and a one-product campaign page with the store's own order form, in English and Bangla.",
  author: { name: "Scalius" },
  icon: "assets/icon.svg",
  screenshots: ["assets/theme-computer.webp", "assets/theme-phone.webp"],
  categories: ["store-design"],
  changelogUrl: `${SOURCE}/commits/mono-repo/plugins/noor`,
  support: { url: `${SOURCE}/issues` },
  translations: {
    bn: {
      name: "শোরুম থিম",
      tagline: "অল্প কিছু দামি জিনিসের জন্য, ক্যাম্পেইন পেজসহ",
      description: "যে দোকানে অল্প কিছু দামি জিনিস, যেখানে কাস্টমার কেনার আগে কথা বলেন: সাদা পেজে বড় ছবি, আর কীভাবে তৈরি তা বলার জায়গা। সঙ্গে একটি বাছাই করা পণ্য, ছবিতে পয়েন্ট, গল্পের পাশে সংখ্যা, রিভিউ, ভিডিও, ছবির দেয়াল আর স্টোরের নিজের অর্ডার ফর্মসহ এক পণ্যের ক্যাম্পেইন পেজ।",
    },
  },
  storefront: {
    sections,
    skins,
    templates,
    pagePresets,
    islands: [
      { name: "rail", description: "Previous and next buttons for scrolling rows." },
      { name: "slideshow", description: "Autoplay, arrows, dots and thumbnails for slideshows and photos." },
      { name: "video", description: "Starts a muted video on screen, when the buyer allows motion." },
      { name: "countdown", description: "Counts down to an offer's end." },
      { name: "landing-link", description: "Points the campaign's order buttons at the order form on the page." },
      { name: "landing-bar", description: "Shows the phone order bar while the order form is off screen." },
    ],
    stylesheet: true,
  },
});

export default definePlugin({ manifest });

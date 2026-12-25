// Scalius Bangladesh pack (`scalius.bangladesh`): what a Bangladeshi store
// needs that a store elsewhere does not, as one first-party app built only on
// the public plugin contract. A store outside Bangladesh carries none of it.
//
// Every service is a feature (`manifest.features`) the merchant turns on by
// itself: the pack asks for nothing at activation, and each feature asks
// only for its own hosts and scopes when it is turned on. An off feature's
// provider, settings, routes and jobs do not exist for the running app.
//
// - SMS (sms.ts): SMS.net.bd, BDBulkSMS, MIM SMS and GenNet iSMS as SMS
//   providers. The merchant chooses one in Settings → Notifications; order
//   messages and sign-in codes go through it.
// - Fraud checks (fraud.ts): FraudBD, FraudGuard, eCourier Fraud Alert and
//   the custom fraudchecker.link API on the order page (advice, never
//   blocking), for Bangladesh buyers only.
// - Payments: bKash (bkash/) and Nagad (nagad/, unverified) as hosted
//   wallet payment providers, and SSLCommerz (sslcommerz.ts) as a hosted payment provider
//   (cards, mobile wallets, internet banking): sessions, IPN and return
//   validation through SSLCommerz's validation API, refunds. The old
//   /webhooks/sslcommerz and /payment/sslcommerz/* URLs keep reaching it.
// - Couriers (couriers.ts): Pathao and Steadfast as courier providers:
//   booking, tracking, Steadfast's lookup by order number, and tracking pushes
//   (the platform's courier webhook route, and the old /webhooks/pathao and
//   /webhooks/steadfast URLs). Pathao books by its own place ids, which the
//   platform reads from the places (`locations`).
// - Places (places.ts): the City/Thana/Area directory, loaded through the
//   place import by the `load_places` background job, which turning the places feature on starts
//   and the hourly `places_sync` restarts until the store has the current dataset;
//   "Refresh from Pathao" (pathao-places.ts) re-reads Pathao's live list.
//
// Each provider names the settings it needs (`providers.*[].settings`), so
// the dashboard shows each one ready or not on its own.

import {
  adminLocale,
  definePlugin,
  PLUGIN_API_VERSION,
  ui,
  type PluginJob,
  type PluginFeatureInput,
  type PluginManifestInput,
  type PluginRouteRequest,
} from "@scalius/plugin-sdk";
import { STATUS_WORDS, STEADFAST_HOSTS, courierProviders } from "./couriers";
import { FRAUD_CHECKERS, fraudProviders } from "./fraud";
import { PATHAO_HOSTS, keepPathaoKeyAlive } from "./pathao-client";
import { continuePathaoRefresh, pathaoRefreshRunning, readPathaoRefresh, startPathaoRefresh, type PathaoRefreshState } from "./pathao-places";
import { loadPlacesStep, PLACES_JOB, PLACES_TOTAL, PLACES_VERSION, placesCurrent, readPlacesState, runningPlacesLoad, startPlacesLoad, type PlacesState } from "./places";
import { SMS_HOSTS, smsProviders } from "./sms";
import { SSLCOMMERZ_AMOUNT_LIMITS, SSLCOMMERZ_HOSTS, paymentProviders } from "./sslcommerz";
import { BKASH_HOSTS, BKASH_PROVIDER, BKASH_SETTINGS, BKASH_OBJECTS, bkashProviders } from "./bkash";
import { NAGAD_HOSTS, NAGAD_PROVIDER, NAGAD_SETTINGS, NAGAD_SETTINGS_BN, NAGAD_OBJECTS, nagadProviders } from "./nagad";

// Each field belongs to one provider (`group: <provider id>`): the dashboard
// shows it only in that provider's setup sheet, where the provider is in
// Settings (Notifications, Shipping, Payments, Apps and integrations), so the
// labels need no provider prefix.
type Group = "smsnetbd" | "bdbulksms" | "mimsms" | "gennet" | "fraudchecker" | "fraudbd" | "fraudguard" | "ecourier" | "pathao" | "steadfast" | "sslcommerz";
const secret = (group: Group, key: string, label: string, help?: string) => ({ key, label, type: "secret" as const, group, ...(help ? { help } : {}) });
const text = (group: Group, key: string, label: string, maxLength: number, help?: string) =>
  ({ key, label, type: "text" as const, maxLength, group, ...(help ? { help } : {}) });
const url = (group: Group, key: string, label: string, fallback: string, help = "Change it only when the service gives you another address.") =>
  ({ key, label, type: "url" as const, default: fallback, help, group });
const choice = (group: Group, key: string, label: string, options: Array<[string, string]>, fallback: string) =>
  ({ key, label, type: "select" as const, options: options.map(([value, text]) => ({ value, label: text })), default: fallback, group });

/**
 * Where SSLCommerz's API credentials come from: the email it sends when a
 * store is registered. The store password is that API password, not the
 * merchant panel login, and the panel does not show it.
 */
const SSLCOMMERZ_HELP = {
  storeId: "From the API credentials email SSLCommerz sent when your store was registered (sandbox and live stores each have their own).",
  storePassword: "The API store password from that same email, not your merchant panel login. The panel doesn't show it: if it's lost, ask SSLCommerz support to send it again.",
};
const SSLCOMMERZ_SETTINGS_BN = {
  sslcommerz_store_id: {
    label: "স্টোর আইডি",
    help: "স্টোর রেজিস্টার করার সময় SSLCommerz যে এপিআই ক্রেডেনশিয়াল ইমেইল পাঠিয়েছে, সেখান থেকে (স্যান্ডবক্স ও লাইভ স্টোরের আলাদা)।",
  },
  sslcommerz_store_password: {
    label: "স্টোর পাসওয়ার্ড",
    help: "একই ইমেইলের এপিআই স্টোর পাসওয়ার্ড, মার্চেন্ট প্যানেলের লগইন পাসওয়ার্ড নয়। প্যানেলে এটি দেখা যায় না: হারিয়ে গেলে SSLCommerz সাপোর্টকে আবার পাঠাতে বলুন।",
  },
};

const SETTINGS = [
  secret("smsnetbd", "smsnetbd_api_key", "API key"),
  text("smsnetbd", "smsnetbd_sender_id", "Sender ID", 128, "Only when SMS.net.bd approved a sender ID for you."),
  secret("bdbulksms", "bdbulksms_token", "Token"),
  text("mimsms", "mimsms_username", "Username (email)", 320),
  secret("mimsms", "mimsms_api_key", "API key"),
  text("mimsms", "mimsms_sender_name", "Sender name", 128, "The sender name registered with MIM SMS."),
  secret("gennet", "gennet_api_token", "API token"),
  { key: "gennet_base_url", label: "Account address", type: "url" as const, group: "gennet" as const, help: "Your account's address, for example https://yourshop.gennet.com.bd." },
  text("gennet", "gennet_sid", "Sender ID (SID)", 128),
  url("fraudchecker", "fraudchecker_api_url", "API URL", "https://fraudchecker.link/api/v1/qc/"),
  secret("fraudchecker", "fraudchecker_token", "Bearer token"),
  url("fraudbd", "fraudbd_api_url", "API URL", "https://fraudbd.com/api/check-courier-info"),
  secret("fraudbd", "fraudbd_api_key", "API key"),
  text("fraudbd", "fraudbd_username", "Username", 200),
  secret("fraudbd", "fraudbd_password", "Password"),
  url("fraudguard", "fraudguard_api_url", "API URL", "https://fraudguard.slope.com.bd/api/v1/fraud-check"),
  secret("fraudguard", "fraudguard_api_key", "API key"),
  secret("fraudguard", "fraudguard_api_secret", "API secret"),
  url("ecourier", "ecourier_api_url", "API URL", "https://backoffice.ecourier.com.bd/api/fraud-status-check"),
  secret("ecourier", "ecourier_api_key", "API key"),
  secret("ecourier", "ecourier_api_secret", "API secret"),
  text("ecourier", "ecourier_user_id", "User ID", 200),
  // Every provider starts on its test system: going live is the merchant's own switch, with live keys.
  url("pathao", "pathao_base_url", "API address", "https://courier-api-sandbox.pathao.com", "Starts on Pathao's test system. For real deliveries, enter https://courier-api.pathao.com with a key from your live account."),
  secret("pathao", "pathao_api_token", "API token", "In Pathao's merchant panel open Developer's API, API V2.0, API Keys and make a key. Tick: Create orders, Check delivery prices, View stores, View orders, Find locations. Copy its API token here."),
  secret("pathao", "pathao_refresh_token", "Refresh token", "Shown with the API token when you make the key (the sandbox gives none). Always save both from the same key. This store renews the key itself, so use it nowhere else: a second store or website needs its own key."),
  text("pathao", "pathao_store_id", "Store ID", 100, "The pickup store in your Pathao merchant account."),
  choice("pathao", "pathao_delivery_type", "Delivery type", [["48", "Regular"], ["12", "Express"]], "48"),
  choice("pathao", "pathao_item_type", "Item type", [["2", "Parcel"], ["1", "Document"]], "2"),
  { key: "pathao_item_weight", label: "Default weight (kg)", type: "number" as const, default: 0.5, min: 0.1, max: 50, group: "pathao" as const, help: "Used when a parcel has no weight. Pathao quotes and books at least 0.5 kg and carries up to 10 kg." },
  secret("pathao", "pathao_webhook_secret", "Webhook secret", "A text of 16 or more characters with upper and lower case letters, a number and a symbol. Enter the same in Pathao's webhook settings, with the URL from Settings → Shipping → Couriers."),
  url("steadfast", "steadfast_base_url", "API address", "https://portal.packzy.com/api/v1"),
  secret("steadfast", "steadfast_api_key", "API key"),
  secret("steadfast", "steadfast_secret_key", "Secret key"),
  secret("steadfast", "steadfast_webhook_secret", "Webhook token", "The Bearer token Steadfast sends with its updates. Left empty, the secret key is used."),
  // Starts on sandbox, like bKash and Nagad: live payments are the merchant's own switch.
  {
    key: "sslcommerz_environment",
    label: "Environment",
    type: "select" as const,
    default: "sandbox",
    options: [{ value: "sandbox", label: "Sandbox (test payments)" }, { value: "live", label: "Live" }],
    group: "sslcommerz" as const,
    help: "Sandbox uses SSLCommerz's test system. Switch to Live together with your live store ID and password.",
  },
  text("sslcommerz", "sslcommerz_store_id", "Store ID", 200, SSLCOMMERZ_HELP.storeId),
  secret("sslcommerz", "sslcommerz_store_password", "Store password", SSLCOMMERZ_HELP.storePassword),
  ...BKASH_SETTINGS,
  ...NAGAD_SETTINGS,
];

/** Each field's help in Bangla, by its English help. */
const BN_HELP: Record<string, string> = {
  "Only when SMS.net.bd approved a sender ID for you.": "শুধু SMS.net.bd আপনার জন্য সেন্ডার আইডি অনুমোদন করলে।",
  "The sender name registered with MIM SMS.": "MIM SMS-এ রেজিস্টার করা প্রেরকের নাম।",
  "Your account's address, for example https://yourshop.gennet.com.bd.": "আপনার অ্যাকাউন্টের ঠিকানা, যেমন https://yourshop.gennet.com.bd।",
  "Change it only when the service gives you another address.": "সেবাটি অন্য ঠিকানা দিলে তবেই বদলান।",
  "Starts on Pathao's test system. For real deliveries, enter https://courier-api.pathao.com with a key from your live account.": "শুরুতে Pathao-র টেস্ট সিস্টেম। আসল ডেলিভারির জন্য https://courier-api.pathao.com দিন, সাথে লাইভ অ্যাকাউন্টের কী।",
  "In Pathao's merchant panel open Developer's API, API V2.0, API Keys and make a key. Tick: Create orders, Check delivery prices, View stores, View orders, Find locations. Copy its API token here.": "Pathao-র মার্চেন্ট প্যানেলে Developer's API, API V2.0, API Keys খুলে একটি কী বানান। টিক দিন: Create orders, Check delivery prices, View stores, View orders, Find locations। তার এপিআই টোকেন এখানে দিন।",
  "Shown with the API token when you make the key (the sandbox gives none). Always save both from the same key. This store renews the key itself, so use it nowhere else: a second store or website needs its own key.": "কী বানানোর সময় এপিআই টোকেনের সাথে দেখায় (স্যান্ডবক্স দেয় না)। দুটোই সব সময় একই কী থেকে সেভ করুন। এই স্টোর নিজেই কী নবায়ন করে, তাই এটি আর কোথাও ব্যবহার করবেন না: আরেকটি স্টোর বা ওয়েবসাইটের জন্য আলাদা কী লাগবে।",
  "The pickup store in your Pathao merchant account.": "আপনার Pathao মার্চেন্ট অ্যাকাউন্টের পিকআপ স্টোর।",
  "Used when a parcel has no weight. Pathao quotes and books at least 0.5 kg and carries up to 10 kg.": "পার্সেলের ওজন না থাকলে এটি ব্যবহার হয়। Pathao কমপক্ষে ০.৫ কেজি ধরে দাম ও বুকিং করে, আর ১০ কেজি পর্যন্ত বহন করে।",
  "A text of 16 or more characters with upper and lower case letters, a number and a symbol. Enter the same in Pathao's webhook settings, with the URL from Settings → Shipping → Couriers.": "১৬ বা তার বেশি অক্ষরের একটি টেক্সট, যাতে বড় ও ছোট হাতের ইংরেজি অক্ষর, একটি সংখ্যা ও একটি চিহ্ন আছে। Pathao-র ওয়েবহুক সেটিংসে একই টেক্সট দিন, সেটিংস → শিপিং → কুরিয়ার থেকে পাওয়া ইউআরএলসহ।",
  "The Bearer token Steadfast sends with its updates. Left empty, the secret key is used.": "Steadfast তার আপডেটের সাথে যে বেয়ারার টোকেন পাঠায়। খালি রাখলে সিক্রেট কী ব্যবহার হয়।",
  "Sandbox uses SSLCommerz's test system. Switch to Live together with your live store ID and password.": "স্যান্ডবক্স SSLCommerz-এর টেস্ট সিস্টেম ব্যবহার করে। লাইভ স্টোর আইডি ও পাসওয়ার্ডের সাথে একসাথে লাইভে বদলান।",
  "Sandbox uses bKash's test system and test wallets. Switch to Live together with your live credentials.": "স্যান্ডবক্স বিকাশের টেস্ট সিস্টেম ও টেস্ট ওয়ালেট ব্যবহার করে। লাইভ ক্রেডেনশিয়ালের সাথে একসাথে লাইভে বদলান।",
  "From the bKash payment gateway (PGW) credentials bKash sent you.": "বিকাশ আপনাকে যে পেমেন্ট গেটওয়ে (PGW) ক্রেডেনশিয়াল পাঠিয়েছে, সেখান থেকে।",
};

/** Choice labels in Bangla, by their English label. */
const BN_OPTIONS: Record<string, string> = {
  Regular: "সাধারণ",
  Express: "এক্সপ্রেস",
  Parcel: "পার্সেল",
  Document: "ডকুমেন্ট",
  "Sandbox (test payments)": "স্যান্ডবক্স (টেস্ট পেমেন্ট)",
  Live: "লাইভ",
};

/** A field's Bangla: its label, help and choices, from the maps above. */
function bnSetting(field: { label: string; help?: string; options?: ReadonlyArray<{ value: string; label: string }> }) {
  const options = Object.fromEntries((field.options ?? []).flatMap((option) => (BN_OPTIONS[option.label] ? [[option.value, BN_OPTIONS[option.label]!]] : [])));
  return {
    ...(BN_LABELS[field.label] ? { label: BN_LABELS[field.label] } : {}),
    ...(field.help && BN_HELP[field.help] ? { help: BN_HELP[field.help] } : {}),
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}

/** The field labels in Bangla (the dashboard's other language). */
const BN_LABELS: Record<string, string> = {
  "API key": "এপিআই কী",
  "API token": "এপিআই টোকেন",
  "API secret": "এপিআই সিক্রেট",
  "API URL": "এপিআই ইউআরএল",
  "App key": "অ্যাপ কী",
  "App secret": "অ্যাপ সিক্রেট",
  "API address": "এপিআই ঠিকানা",
  "Account address": "অ্যাকাউন্টের ঠিকানা",
  "Bearer token": "বেয়ারার টোকেন",
  "Default weight (kg)": "ডিফল্ট ওজন (কেজি)",
  "Delivery type": "ডেলিভারির ধরন",
  Environment: "পরিবেশ",
  "Store password": "স্টোর পাসওয়ার্ড",
  "Item type": "পার্সেলের ধরন",
  Password: "পাসওয়ার্ড",
  "Refresh token": "রিফ্রেশ টোকেন",
  "Secret key": "সিক্রেট কী",
  "Sender ID": "সেন্ডার আইডি",
  "Sender ID (SID)": "সেন্ডার আইডি (SID)",
  "Sender name": "প্রেরকের নাম",
  "Store ID": "স্টোর আইডি",
  Token: "টোকেন",
  "User ID": "ইউজার আইডি",
  Username: "ইউজারনেম",
  "Username (email)": "ইউজারনেম (ইমেইল)",
  "Webhook secret": "ওয়েবহুক সিক্রেট",
  "Webhook token": "ওয়েবহুক টোকেন",
};

/** Each service's own hosts (a feature reaches only these). */
const FRAUD_HOSTS = (id: keyof typeof FRAUD_CHECKERS) => [...FRAUD_CHECKERS[id].hosts];
const SMS_HOST = (index: number) => [SMS_HOSTS[index]!];

type FeatureCopy = { name: string; description: string; bn: { name: string; description: string } };

// The buyer data a service receives (COMMERCE-HOOKS H5): each feature asks
// for exactly the protected customer data its provider's port carries.
/** SMS gateways, fraud checks and bKash: the buyer's phone. */
const BUYER_PHONE = ["read_customer_phones"] as const;
/** Couriers (and SSLCommerz): the recipient's name, phone and street address. */
const PARCEL_RECIPIENT = ["read_customer_names", "read_customer_phones", "read_customer_addresses"] as const;

/** The pack's features: one per service, every one off until the merchant turns it on. */
const FEATURES = {
  places: {
    name: "Bangladesh places",
    description: "The City, Thana and Area list (Pathao's delivery places) for addresses and shipping zones. Loads about 11,500 places through the place import; it adds and updates places, never deletes one.",
    bn: { name: "বাংলাদেশের এলাকা", description: "ঠিকানা ও শিপিং জোনের জন্য শহর, থানা ও এলাকার তালিকা (Pathao-র ডেলিভারি এলাকা)। প্লেস ইমপোর্ট দিয়ে প্রায় ১১,৫০০ এলাকা লোড করে; এলাকা যোগ ও হালনাগাদ করে, কখনো মোছে না।" },
  },
  sslcommerz: {
    name: "SSLCommerz",
    description: "Take card, mobile wallet and internet banking payments on SSLCommerz's page. Needs an SSLCommerz merchant account.",
    bn: { name: "SSLCommerz", description: "SSLCommerz-এর পেজে কার্ড, মোবাইল ওয়ালেট ও ইন্টারনেট ব্যাংকিং পেমেন্ট নিন। SSLCommerz মার্চেন্ট অ্যাকাউন্ট লাগবে।" },
  },
  bkash: {
    name: "bKash",
    description: "Take bKash payments at checkout. Needs a bKash merchant account with payment gateway (PGW) keys; a personal bKash number won't do. An order is paid only after bKash confirms the payment to Scalius directly. Refund from the order page.",
    bn: { name: "বিকাশ", description: "চেকআউটে বিকাশ পেমেন্ট নিন। পেমেন্ট গেটওয়ে (PGW) কী-সহ বিকাশ মার্চেন্ট অ্যাকাউন্ট লাগবে; সাধারণ বিকাশ নম্বরে হবে না। বিকাশ সরাসরি Scalius-কে নিশ্চিত করার পরই অর্ডার পেইড হয়। অর্ডার পেজ থেকে রিফান্ড করুন।" },
  },
  nagad: {
    name: "Nagad (unverified)",
    description: "Nagad online checkout. Needs a Nagad merchant account. Built from Nagad's published API without sandbox access: confirm it with your live account before taking real payments.",
    bn: { name: "নগদ (যাচাই করা হয়নি)", description: "নগদ মার্চেন্ট অ্যাকাউন্ট লাগবে। স্যান্ডবক্স ছাড়া নগদের প্রকাশিত API দেখে তৈরি নগদ অনলাইন চেকআউট। আসল পেমেন্ট নেওয়ার আগে একটি লাইভ নগদ মার্চেন্ট অ্যাকাউন্টে যাচাই করে নিন।" },
  },
  pathao: {
    name: "Pathao",
    description: "Book, track and follow Pathao deliveries. Needs a Pathao merchant account. It also reads Pathao's live City, Thana and Area list into your places (Refresh from Pathao).",
    bn: { name: "Pathao", description: "Pathao ডেলিভারি বুক, ট্র্যাক ও অনুসরণ করুন। Pathao মার্চেন্ট অ্যাকাউন্ট লাগবে। Pathao-র হালনাগাদ শহর, থানা ও এলাকার তালিকাও আপনার এলাকায় আনে (Pathao থেকে হালনাগাদ)।" },
  },
  steadfast: {
    name: "Steadfast",
    description: "Book, track and follow Steadfast deliveries, and find a parcel by order number. Needs a Steadfast merchant account.",
    bn: { name: "Steadfast", description: "Steadfast ডেলিভারি বুক, ট্র্যাক ও অনুসরণ করুন, আর অর্ডার নম্বর দিয়ে পার্সেল খুঁজুন। Steadfast মার্চেন্ট অ্যাকাউন্ট লাগবে।" },
  },
  smsnetbd: {
    name: "SMS.net.bd",
    description: "Send order messages and sign-in codes by SMS through SMS.net.bd. Needs an account there.",
    bn: { name: "SMS.net.bd", description: "SMS.net.bd দিয়ে অর্ডারের মেসেজ আর সাইন-ইন কোড এসএমএসে পাঠান। সেখানে অ্যাকাউন্ট লাগবে।" },
  },
  bdbulksms: {
    name: "BDBulkSMS (GreenWeb)",
    description: "Send order messages and sign-in codes by SMS through BDBulkSMS. Needs an account there.",
    bn: { name: "BDBulkSMS (GreenWeb)", description: "BDBulkSMS দিয়ে অর্ডারের মেসেজ আর সাইন-ইন কোড এসএমএসে পাঠান। সেখানে অ্যাকাউন্ট লাগবে।" },
  },
  mimsms: {
    name: "MIM SMS",
    description: "Send order messages and sign-in codes by SMS through MIM SMS. Needs an account there.",
    bn: { name: "MIM SMS", description: "MIM SMS দিয়ে অর্ডারের মেসেজ আর সাইন-ইন কোড এসএমএসে পাঠান। সেখানে অ্যাকাউন্ট লাগবে।" },
  },
  gennet: {
    name: "GenNet iSMS",
    description: "Send order messages and sign-in codes by SMS through your GenNet iSMS account.",
    bn: { name: "GenNet iSMS", description: "আপনার GenNet iSMS অ্যাকাউন্ট দিয়ে অর্ডারের মেসেজ আর সাইন-ইন কোড এসএমএসে পাঠান।" },
  },
  fraudbd: {
    name: "FraudBD",
    description: "Check a Bangladesh buyer's courier history with FraudBD from the order page. Needs its API key. Advice only: it never blocks an order.",
    bn: { name: "FraudBD", description: "অর্ডার পেজ থেকে FraudBD দিয়ে কাস্টমারের কুরিয়ার ইতিহাস দেখুন। এর API কী লাগবে। শুধু পরামর্শ: কোনো অর্ডার আটকায় না।" },
  },
  fraudguard: {
    name: "FraudGuard",
    description: "Check a Bangladesh buyer's courier history with FraudGuard from the order page. Needs its API key. Advice only: it never blocks an order.",
    bn: { name: "FraudGuard", description: "অর্ডার পেজ থেকে FraudGuard দিয়ে কাস্টমারের কুরিয়ার ইতিহাস দেখুন। এর API কী লাগবে। শুধু পরামর্শ: কোনো অর্ডার আটকায় না।" },
  },
  ecourier: {
    name: "eCourier Fraud Alert",
    description: "Check a Bangladesh buyer's courier history with eCourier from the order page. Needs its API key. Advice only: it never blocks an order.",
    bn: { name: "eCourier Fraud Alert", description: "অর্ডার পেজ থেকে eCourier দিয়ে কাস্টমারের কুরিয়ার ইতিহাস দেখুন। এর API কী লাগবে। শুধু পরামর্শ: কোনো অর্ডার আটকায় না।" },
  },
  fraudchecker: {
    name: "FraudChecker (custom API)",
    description: "Check a Bangladesh buyer's courier history with the fraudchecker.link API from the order page. Needs its API key. Advice only: it never blocks an order.",
    bn: { name: "FraudChecker (কাস্টম API)", description: "অর্ডার পেজ থেকে fraudchecker.link API দিয়ে কাস্টমারের কুরিয়ার ইতিহাস দেখুন। এর API কী লাগবে। শুধু পরামর্শ: কোনো অর্ডার আটকায় না।" },
  },
} satisfies Record<string, FeatureCopy>;

const feature = (id: keyof typeof FEATURES, parts: Omit<PluginFeatureInput, "id" | "name" | "description">): PluginFeatureInput => ({
  id,
  name: FEATURES[id].name,
  description: FEATURES[id].description,
  ...parts,
});

export const manifest = {
  id: "scalius.bangladesh",
  name: "Bangladesh pack",
  version: "2.2.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Everything a store in Bangladesh needs in one app, each service turned on by itself: take payments with bKash, Nagad or SSLCommerz (cards, wallets and internet banking); book, track and follow deliveries with Pathao and Steadfast; send order messages and sign-in codes through SMS.net.bd, BDBulkSMS, MIM SMS or GenNet; check a buyer's courier history with FraudBD, FraudGuard, eCourier or FraudChecker from the order page; and load the City, Thana and Area list for addresses and shipping zones.",
  author: { name: "Scalius" },
  icon: "assets/icon.svg",
  tagline: "bKash, Nagad, SSLCommerz, couriers, SMS, fraud checks and places",
  categories: ["payments", "shipping", "notifications"],
  countries: ["BD"],
  support: { url: "https://github.com/scaliuslabs/scalius-commerce-lite/issues" },
  documentationUrl: "https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/plugins/bangladesh/README.md",
  changelogUrl: "https://github.com/scaliuslabs/scalius-commerce-lite/commits/mono-repo/plugins/bangladesh",
  minPlatformVersion: "1.0.0",
  // The base asks for nothing: every service is a feature with its own access.
  scopes: [],
  allowedHosts: [],
  settings: SETTINGS,
  objects: { ...BKASH_OBJECTS, ...NAGAD_OBJECTS },
  features: [
    // The place import (dashboard.delivery_locations.import): it adds and updates places, never deletes.
    feature("places", {
      recommended: true,
      deliveryPlaces: ["BD"],
      scopes: ["write_places"],
      routes: { admin: ["places", "load-places"] },
      admin: ["places"],
      cron: ["places_sync"],
    }),
    // bKash pre-fills the wallet number from the buyer's phone.
    feature("bkash", { providers: ["bkash"], allowedHosts: [BKASH_HOSTS.sandbox, BKASH_HOSTS.live], scopes: [...BUYER_PHONE] }),
    // Nagad's checkout takes no buyer details.
    feature("nagad", { providers: ["nagad"], allowedHosts: NAGAD_HOSTS }),
    // SSLCommerz's session requires the buyer's name, email, phone and address.
    feature("sslcommerz", { providers: ["sslcommerz"], allowedHosts: [SSLCOMMERZ_HOSTS.sandbox, SSLCOMMERZ_HOSTS.live], scopes: [...PARCEL_RECIPIENT, "read_customer_emails"] }),
    // Refresh from Pathao writes Pathao's ids onto the places, through the place import.
    feature("pathao", {
      providers: ["pathao"],
      allowedHosts: PATHAO_HOSTS,
      scopes: ["write_places", ...PARCEL_RECIPIENT],
      routes: { admin: ["refresh-pathao-places"] },
      cron: ["pathao_places", "pathao_key"],
    }),
    feature("steadfast", { providers: ["steadfast"], allowedHosts: STEADFAST_HOSTS, scopes: [...PARCEL_RECIPIENT] }),
    feature("smsnetbd", { providers: ["smsnetbd"], allowedHosts: SMS_HOST(0), scopes: [...BUYER_PHONE] }),
    feature("bdbulksms", { providers: ["bdbulksms"], allowedHosts: SMS_HOST(1), scopes: [...BUYER_PHONE] }),
    feature("mimsms", { providers: ["mimsms"], allowedHosts: SMS_HOST(2), scopes: [...BUYER_PHONE] }),
    feature("gennet", { providers: ["gennet"], allowedHosts: SMS_HOST(3), scopes: [...BUYER_PHONE] }),
    feature("fraudbd", { providers: ["fraudbd"], allowedHosts: FRAUD_HOSTS("fraudbd"), scopes: [...BUYER_PHONE] }),
    feature("fraudguard", { providers: ["fraudguard"], allowedHosts: FRAUD_HOSTS("fraudguard"), scopes: [...BUYER_PHONE] }),
    feature("ecourier", { providers: ["ecourier"], allowedHosts: FRAUD_HOSTS("ecourier"), scopes: [...BUYER_PHONE] }),
    feature("fraudchecker", { providers: ["fraudchecker"], allowedHosts: FRAUD_HOSTS("fraudchecker"), scopes: [...BUYER_PHONE] }),
  ],
  providers: {
    payment: [
      BKASH_PROVIDER,
      NAGAD_PROVIDER,
      {
        id: "sslcommerz",
        name: "SSLCommerz",
        icon: "assets/sslcommerz.png",
        // SSLCommerz's page offers cards, wallets and banking.
        checkoutName: "Pay online",
        checkoutDescription: "bKash, Nagad, cards and more",
        flow: "hosted",
        chargeCurrencies: ["BDT"],
        amountLimits: SSLCOMMERZ_AMOUNT_LIMITS,
        operations: ["verifyReturn", "queryPayment", "refund", "refundStatus", "testConnection"],
        settings: ["sslcommerz_environment", "sslcommerz_store_id", "sslcommerz_store_password"],
        environmentSetting: "sslcommerz_environment",
        // A failed or cancelled return posts the merchant reference unsigned: it only names the attempt to release.
        returnCorrelationField: "tran_id",
      },
    ],
    courier: [
      {
        id: "pathao",
        name: "Pathao",
        icon: "assets/pathao.svg",
        countries: ["BD"],
        operations: ["rates", "verifyWebhook", "testConnection"],
        settings: ["pathao_base_url", "pathao_api_token", "pathao_store_id"],
        trackingUrl: "https://merchant.pathao.com/tracking?consignment_id={trackingId}",
        statusWords: STATUS_WORDS.pathao,
        // Pathao books by its own city and zone (and area) ids, kept on the places.
        locations: { key: "pathao", required: ["city", "zone"], numeric: true },
        // Chosen per booking; the settings' delivery and item type are the defaults.
        bookingOptions: [
          { key: "deliveryType", label: "Delivery type", type: "select", choices: [{ value: 48, label: "Regular" }, { value: 12, label: "Express" }] },
          { key: "itemType", label: "Item type", type: "select", choices: [{ value: 2, label: "Parcel" }, { value: 1, label: "Document" }] },
        ],
      },
      {
        id: "steadfast",
        name: "Steadfast",
        icon: "assets/steadfast.svg",
        countries: ["BD"],
        operations: ["findShipment", "verifyWebhook", "testConnection"],
        settings: ["steadfast_base_url", "steadfast_api_key", "steadfast_secret_key"],
        trackingUrl: "https://steadfast.com.bd/t/{trackingId}",
        statusWords: STATUS_WORDS.steadfast,
      },
    ],
    sms: [
      { id: "smsnetbd", name: "SMS.net.bd", operations: ["testConnection"], settings: ["smsnetbd_api_key"] },
      { id: "bdbulksms", name: "BDBulkSMS (GreenWeb)", operations: ["testConnection"], settings: ["bdbulksms_token"] },
      { id: "mimsms", name: "MIM SMS", operations: ["testConnection"], settings: ["mimsms_username", "mimsms_api_key", "mimsms_sender_name"] },
      // GenNet dedupes on csms_id (the message's key), so a lost answer may be sent again; the other gateways do not.
      { id: "gennet", name: "GenNet iSMS", dedupesOnIdempotencyKey: true, settings: ["gennet_api_token", "gennet_base_url", "gennet_sid"] },
    ],
    courier_history: [
      { id: "fraudbd", name: "FraudBD", countries: ["BD"], operations: ["testConnection"], settings: ["fraudbd_api_url", "fraudbd_api_key", "fraudbd_username", "fraudbd_password"] },
      { id: "fraudguard", name: "FraudGuard", countries: ["BD"], operations: ["testConnection"], settings: ["fraudguard_api_url", "fraudguard_api_key", "fraudguard_api_secret"] },
      { id: "ecourier", name: "eCourier Fraud Alert", countries: ["BD"], operations: ["testConnection"], settings: ["ecourier_api_url", "ecourier_api_key", "ecourier_api_secret", "ecourier_user_id"] },
      { id: "fraudchecker", name: "FraudChecker (custom API)", countries: ["BD"], operations: ["testConnection"], settings: ["fraudchecker_api_url", "fraudchecker_token"] },
    ],
  },
  routes: {
    admin: [
      { name: "places", methods: ["GET"], description: "Whether the Bangladesh places are loaded." },
      { name: "load-places", methods: ["POST"], description: "Loads the Bangladesh places now." },
      { name: "refresh-pathao-places", methods: ["POST"], description: "Reads Pathao's live place list into the store's places." },
    ],
  },
  admin: {
    pages: [{ id: "places", title: "Bangladesh places", placement: "settings", route: "places" }],
  },
  // Loads the places a few chunks a step (places.ts), each step a run of its own.
  jobs: [{ name: "load_places", title: "Load Bangladesh places" }],
  cron: [
    { name: "places_sync", schedule: "17 * * * *" },
    // Continues a Pathao refresh under way (a few dozen Pathao calls a run); otherwise it reads one KV key.
    { name: "pathao_places", schedule: "*/5 * * * *" },
    // Renews Pathao's key before it dies unused, and tells staff when it stopped working.
    { name: "pathao_key", schedule: "41 * * * *" },
  ],
  // A fraud service may take its full 10 s (standard capacity; small capacity caps every run at 10 s).
  limits: { wallMs: 30_000 },
  translations: {
    bn: {
      name: "বাংলাদেশ প্যাক",
      tagline: "বিকাশ, নগদ, SSLCommerz, কুরিয়ার, এসএমএস, ফ্রড চেক ও এলাকা",
      description: "বাংলাদেশের দোকানের যা দরকার, এক অ্যাপে, প্রতিটি সেবা আলাদা করে চালু হয়: বিকাশ, নগদ বা SSLCommerz দিয়ে পেমেন্ট নিন (কার্ড, ওয়ালেট ও ইন্টারনেট ব্যাংকিং); Pathao আর Steadfast দিয়ে ডেলিভারি বুক করুন ও ট্র্যাক করুন; SMS.net.bd, BDBulkSMS, MIM SMS বা GenNet দিয়ে অর্ডারের মেসেজ আর সাইন-ইন কোড পাঠান; অর্ডার পেজ থেকে FraudBD, FraudGuard, eCourier বা FraudChecker দিয়ে কাস্টমারের কুরিয়ার ইতিহাস দেখুন; আর ঠিকানা ও শিপিং জোনের জন্য শহর, থানা ও এলাকার তালিকা লোড করুন।",
      pages: { places: "বাংলাদেশের এলাকা" },
      jobs: { load_places: "বাংলাদেশের এলাকা লোড করুন" },
      providers: {
        ...Object.fromEntries(Object.entries(FEATURES).filter(([id]) => id !== "places").map(([id, copy]) => [id, { name: copy.bn.name }])),
        bkash: { name: "বিকাশ", checkoutName: "বিকাশ" },
        nagad: { name: "নগদ (যাচাই করা হয়নি)", checkoutName: "নগদ" },
        sslcommerz: { name: "SSLCommerz", checkoutName: "অনলাইনে পেমেন্ট করুন", checkoutDescription: "বিকাশ, নগদ, কার্ড ও আরও অনেক পদ্ধতি" },
      },
      features: Object.fromEntries(Object.entries(FEATURES).map(([id, copy]) => [id, copy.bn])),
      settings: {
        ...Object.fromEntries(SETTINGS.flatMap((field) => {
          const bn = bnSetting(field);
          return Object.keys(bn).length > 0 ? [[field.key, bn]] : [];
        })),
        ...NAGAD_SETTINGS_BN,
        ...SSLCOMMERZ_SETTINGS_BN,
      },
      objects: {
        bkash_payments: { name: "বিকাশ পেমেন্ট", fields: { attempt_hash: { name: "চেষ্টার হ্যাশ" }, data: { name: "পেমেন্ট" } } },
        bkash_refunds: { name: "বিকাশ রিফান্ড", fields: { refund_trx_id: { name: "রিফান্ড লেনদেন" }, data: { name: "রিফান্ড" } } },
        nagad_payments: {
          name: "নগদ পেমেন্ট",
          fields: { attempt: { name: "চেষ্টা" }, generation: { name: "জেনারেশন" }, payment_reference_id: { name: "পেমেন্ট রেফারেন্স" }, data: { name: "পেমেন্ট" } },
        },
      },
    },
  },
} satisfies PluginManifestInput;

const COPY = {
  en: {
    title: "Bangladesh places",
    description: "Cities, thanas and areas for addresses and shipping zones, from Pathao's delivery places.",
    loaded: "Loaded",
    loading: "Loading",
    notLoaded: "Not loaded",
    places: "Places in the dataset",
    sent: "Places sent",
    created: "Created",
    updated: "Updated",
    conflicts: "Not applied",
    version: "Dataset version",
    load: "Load places now",
    progress: "Places loaded",
    loadedToast: "The Bangladesh places are loaded.",
    startedToast: "Loading the Bangladesh places. It takes a minute or two; this page shows how far it is.",
    retryLater: "Places load again within the hour.",
    keep: "Removing the app keeps every place: zones, tax regions and addresses use them.",
    next: "Turn on each service you use under Features on this app's page. Then enter its keys where it is set up: payments in Settings → Payments, couriers in Settings → Shipping → Couriers, SMS in Settings → Notifications, fraud checkers in Settings → Apps and integrations.",
    pathaoTitle: "Pathao's live places",
    pathaoDescription: "Reads Pathao's current cities, thanas and areas into your places, a few dozen at a time, and links them for Pathao bookings. It needs Pathao's keys (Settings → Shipping → Couriers).",
    pathaoIdle: "Not refreshed",
    pathaoRunning: "Refreshing",
    pathaoDone: "Refreshed",
    pathaoPhase: "Step",
    phases: { cities: "Cities", zones: "Thanas", areas: "Areas", done: "Done" },
    pathaoNext: "Read so far",
    pathaoStarted: "Started",
    pathaoRefresh: "Refresh from Pathao",
    pathaoContinue: "Continue now",
    pathaoToastDone: "Pathao's places are refreshed.",
    pathaoToastRunning: "Refreshing Pathao's places. It continues every few minutes.",
  },
  bn: {
    title: "বাংলাদেশের এলাকা",
    description: "ঠিকানা ও শিপিং জোনের জন্য শহর, থানা ও এলাকা, Pathao-র ডেলিভারি এলাকা থেকে।",
    loaded: "লোড হয়েছে",
    loading: "লোড হচ্ছে",
    notLoaded: "লোড হয়নি",
    places: "ডেটাসেটের এলাকা",
    sent: "পাঠানো এলাকা",
    created: "তৈরি",
    updated: "হালনাগাদ",
    conflicts: "প্রয়োগ হয়নি",
    version: "ডেটাসেটের সংস্করণ",
    load: "এখনই এলাকা লোড করুন",
    progress: "লোড হওয়া এলাকা",
    loadedToast: "বাংলাদেশের এলাকা লোড হয়েছে।",
    startedToast: "বাংলাদেশের এলাকা লোড হচ্ছে। এক-দুই মিনিট লাগবে; কতটা হলো এই পেজে দেখা যাবে।",
    retryLater: "এক ঘণ্টার মধ্যে এলাকা আবার লোড হবে।",
    keep: "অ্যাপ সরালেও সব এলাকা থাকে: জোন, ট্যাক্স অঞ্চল আর ঠিকানা এগুলো ব্যবহার করে।",
    next: "এই অ্যাপের পেজে Features-এ আপনি যে সেবাগুলো ব্যবহার করেন সেগুলো চালু করুন। তারপর যেখানে সেটি সেট আপ হয় সেখানে তার কী দিন: পেমেন্ট Settings → Payments-এ, কুরিয়ার Settings → Shipping → Couriers-এ, এসএমএস Settings → Notifications-এ, ফ্রড চেকার Settings → Apps and integrations-এ।",
    pathaoTitle: "Pathao-র হালনাগাদ এলাকা",
    pathaoDescription: "Pathao-র বর্তমান শহর, থানা ও এলাকা অল্প অল্প করে আপনার এলাকায় আনে, আর Pathao বুকিংয়ের জন্য যুক্ত করে। এর জন্য Pathao-র কী লাগবে (Settings → Shipping → Couriers)।",
    pathaoIdle: "হালনাগাদ হয়নি",
    pathaoRunning: "হালনাগাদ হচ্ছে",
    pathaoDone: "হালনাগাদ হয়েছে",
    pathaoPhase: "ধাপ",
    phases: { cities: "শহর", zones: "থানা", areas: "এলাকা", done: "শেষ" },
    pathaoNext: "এ পর্যন্ত পড়া",
    pathaoStarted: "শুরু",
    pathaoRefresh: "Pathao থেকে হালনাগাদ করুন",
    pathaoContinue: "এখনই চালিয়ে যান",
    pathaoToastDone: "Pathao-র এলাকা হালনাগাদ হয়েছে।",
    pathaoToastRunning: "Pathao-র এলাকা হালনাগাদ হচ্ছে। কয়েক মিনিট পরপর চলতে থাকবে।",
  },
} as const;

function pathaoCard(request: PluginRouteRequest, refresh: PathaoRefreshState | null) {
  const t = COPY[adminLocale(request)];
  const running = pathaoRefreshRunning(refresh);
  const status = running ? ui.badge(t.pathaoRunning, "warning") : refresh ? ui.badge(t.pathaoDone, "success") : ui.badge(t.pathaoIdle, "neutral");
  return ui.card(t.pathaoTitle, [
    ...(refresh?.error ? [ui.banner("warning", refresh.error)] : []),
    ui.text(t.pathaoDescription, { tone: "neutral", size: "sm" }),
    status,
    ...(refresh ? [ui.keyValue([
      { label: t.pathaoPhase, value: t.phases[refresh.phase] },
      { label: t.pathaoNext, value: String(refresh.next) },
      { label: t.created, value: String(refresh.created) },
      { label: t.updated, value: String(refresh.updated) },
      { label: t.pathaoStarted, value: refresh.startedAt.slice(0, 16).replace("T", " ") },
    ])] : []),
    ui.button(running ? t.pathaoContinue : t.pathaoRefresh, ui.route("refresh-pathao-places")),
  ]);
}

function placesPage(request: PluginRouteRequest, state: PlacesState | null, load: PluginJob | null, refresh: PathaoRefreshState | null, pathao: boolean) {
  const t = COPY[adminLocale(request)];
  const current = placesCurrent(state);
  const sent = state && state.version === PLACES_VERSION ? state.next : 0;
  const status = current ? ui.badge(t.loaded, "success") : load || sent > 0 ? ui.badge(t.loading, "warning") : ui.badge(t.notLoaded, "warning");
  return ui.page([
    ...(state?.error ? [ui.banner("critical", state.error)] : []),
    ui.card(t.title, [
      status,
      // The load's progress, refreshed while it runs.
      ...(load && !current ? [ui.progress(t.progress, Math.max(sent, load.progress.done), PLACES_TOTAL, { live: true })] : []),
      ui.keyValue([
        { label: t.places, value: PLACES_TOTAL },
        { label: t.sent, value: sent },
        { label: t.created, value: state?.created ?? 0 },
        { label: t.updated, value: state?.updated ?? 0 },
        { label: t.conflicts, value: state?.conflicts ?? 0 },
        { label: t.version, value: PLACES_VERSION.slice(0, 12) },
      ]),
      ui.text(t.keep, { tone: "neutral", size: "sm" }),
    ]),
    // Refresh from Pathao is the Pathao feature's: shown only while it is on.
    ...(pathao ? [pathaoCard(request, refresh)] : []),
    ui.text(t.next),
  ], {
    title: t.title,
    description: t.description,
    ...(current || load ? {} : { actions: [ui.button(t.load, ui.route("load-places"))] }),
  });
}

export default definePlugin({
  manifest,
  providers: { ...paymentProviders, ...bkashProviders, ...nagadProviders, ...courierProviders, ...smsProviders, ...fraudProviders },
  routes: {
    admin: {
      places: async (request, ctx) => {
        const pathao = ctx.features.includes("pathao");
        return { body: placesPage(request, await readPlacesState(ctx), await runningPlacesLoad(ctx), pathao ? await readPathaoRefresh(ctx) : null, pathao) };
      },
      "load-places": async (request, ctx) => {
        const t = COPY[adminLocale(request)];
        if (placesCurrent(await readPlacesState(ctx))) return { body: ui.result({ toast: t.loadedToast, refresh: true }) };
        const load = await startPlacesLoad(ctx);
        return { body: ui.result({ toast: load ? t.startedToast : { message: t.retryLater, tone: "info" }, refresh: true }) };
      },
      "refresh-pathao-places": async (request, ctx) => {
        const t = COPY[adminLocale(request)];
        await startPathaoRefresh(ctx);
        const state = await continuePathaoRefresh(ctx);
        if (state?.error) return { body: ui.result({ toast: { message: state.error, tone: "critical" }, refresh: true }) };
        return { body: ui.result({ toast: pathaoRefreshRunning(state) ? t.pathaoToastRunning : t.pathaoToastDone, refresh: true }) };
      },
    },
  },
  jobs: {
    [PLACES_JOB]: (ctx) => loadPlacesStep(ctx),
  },
  cron: {
    // Restarts a load that stopped (a failed job), and loads a newer dataset after an update.
    places_sync: async (ctx) => {
      await startPlacesLoad(ctx);
    },
    // Continues a Pathao refresh a merchant started; nothing to do otherwise.
    pathao_places: async (ctx) => {
      if (pathaoRefreshRunning(await readPathaoRefresh(ctx))) await continuePathaoRefresh(ctx);
    },
    pathao_key: (ctx) => keepPathaoKeyAlive(ctx),
  },
  lifecycle: {
    // Turning the places on starts their load; its steps run right after, and places_sync restarts a load that stopped.
    enable: async (ctx, { feature: id }) => {
      if (id === "places") await startPlacesLoad(ctx);
    },
    // Places stay: zones, tax regions and addresses point at them.
    uninstall: (ctx, { keepData }) => {
      ctx.log.info("Bangladesh pack removed; the places stay in the store", { keepData });
    },
  },
});

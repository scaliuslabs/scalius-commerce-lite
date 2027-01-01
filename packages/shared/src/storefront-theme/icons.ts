// The icons a merchant can put beside his words: one list for every place that
// has one (a point of a strip, a card, a tab of the phone's bar, a delivery
// fact, an app's `icon` setting). A name is the store's own word for a thing,
// never the drawing's: `icon-drawings.ts` holds what each looks like and
// `icon-words.ts` what a merchant may type to find it, so whoever only checks
// a value loads neither.
import { z } from "zod";

/** The icons by what a shop says with them, in the order the picker shows them. A name never leaves the list: a stored theme may hold it. */
export const STOREFRONT_ICON_GROUPS = {
  delivery: ["truck", "motorbike", "bike", "parcel", "parcel-open", "parcel-check", "plane", "shop", "map", "route", "clock", "timer", "calendar"],
  payment: ["cash", "cash-in-hand", "card", "wallet", "mobile", "bank", "receipt", "savings", "percent", "offers"],
  trust: ["check-badge", "shield", "lock", "medal", "trophy", "thumbs-up", "star", "heart", "return", "exchange", "care", "handshake", "leaf", "recycle"],
  help: ["support", "headset", "chat", "chats", "repair", "info", "guide"],
  goods: [
    "shirt", "shoes", "handbag", "watch", "glasses", "gem", "beauty", "scissors", "ruler", "baby", "toy", "book", "pencil", "school", "luggage",
    "laptop", "headphones", "camera", "tv", "plug", "lamp", "sofa", "bed", "kitchen", "food", "fruit", "vegetable", "milk", "fish", "meat", "sweets", "tea",
    "flower", "plant", "medicine", "sport", "game", "car", "pet", "paint",
  ],
  occasions: ["gift", "cake", "party", "fire", "bolt", "rocket", "crown", "moon", "sun", "winter", "water", "rain"],
  contact: ["call", "mail", "send", "web", "place", "team", "smile"],
  signs: ["home", "categories", "search", "compare", "bag", "cart", "basket", "account", "link", "page", "news", "eye", "bell", "check", "play", "download"],
} as const;
export type StorefrontIconGroup = keyof typeof STOREFRONT_ICON_GROUPS;
export type StorefrontIconName = (typeof STOREFRONT_ICON_GROUPS)[StorefrontIconGroup][number];
export const STOREFRONT_ICON_NAMES = Object.values(STOREFRONT_ICON_GROUPS).flat() as [StorefrontIconName, ...StorefrontIconName[]];
const KNOWN: ReadonlySet<string> = new Set(STOREFRONT_ICON_NAMES);
export const isStorefrontIconName = (value: unknown): value is StorefrontIconName => typeof value === "string" && KNOWN.has(value);

const storeIcon = z.object({ source: z.literal("store"), name: z.enum(STOREFRONT_ICON_NAMES) }).strict();
/** A picture of the merchant's own (a media id), drawn whole at an icon's size. */
const ownIcon = z.object({ source: z.literal("image"), image: z.string().trim().min(1).max(64) }).strict();
export const STOREFRONT_ICON_SOURCES = { store: storeIcon, image: ownIcon } as const;

/** The icon beside something: one of the store's, the merchant's own picture, or none. Absent: the place's own (`storefrontIconOf`). */
export const storefrontIconSchema = z.discriminatedUnion("source", [storeIcon, ownIcon, z.object({ source: z.literal("none") }).strict()]);
export type StorefrontIconValue = z.infer<typeof storefrontIconSchema>;

/** The place's icon: the merchant's choice, else the one the place has by itself. */
export const storefrontIconOf = (value: StorefrontIconValue | undefined, own: StorefrontIconName | null = null): StorefrontIconValue =>
  value ?? (own ? { source: "store", name: own } : { source: "none" });

/** A merchant's point says something is so. */
export const STOREFRONT_POINT_ICON: StorefrontIconName = "check-badge";

/** What the store says of itself, each with its own icon: a strip of delivery facts and the lines under the buy buttons draw the same one. */
export const STOREFRONT_FACT_KINDS = ["delivery", "pickup", "cod", "returns"] as const;
export type StorefrontFactKind = (typeof STOREFRONT_FACT_KINDS)[number];
export const STOREFRONT_FACT_ICONS: Readonly<Record<StorefrontFactKind, StorefrontIconName>> = { delivery: "truck", pickup: "shop", cod: "cash", returns: "return" };
/** The API passes its named icon schema, so its contract states the list once. */
export const storefrontFactIconsSchemaOf = (icon: typeof storefrontIconSchema = storefrontIconSchema) =>
  z.object({ delivery: icon.optional(), pickup: icon.optional(), cod: icon.optional(), returns: icon.optional() }).strict();
export const storefrontFactIconsSchema = storefrontFactIconsSchemaOf();
export type StorefrontFactIcons = z.infer<typeof storefrontFactIconsSchema>;

/** The sign of the cart, in the header and in the phone's bar alike. */
export const STOREFRONT_CART_SIGNS = ["bag", "cart", "basket"] as const satisfies readonly StorefrontIconName[];
export type StorefrontCartSign = (typeof STOREFRONT_CART_SIGNS)[number];
/** How heavy the lines of the icons are, in px, whatever the icon's size. */
export const STOREFRONT_ICON_LINES = { fine: 1.2, normal: 1.6, bold: 2.2 } as const;
export type StorefrontIconLine = keyof typeof STOREFRONT_ICON_LINES;
export const STOREFRONT_ICON_LINE_IDS = Object.keys(STOREFRONT_ICON_LINES) as [StorefrontIconLine, ...StorefrontIconLine[]];

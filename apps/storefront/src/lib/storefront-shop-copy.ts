// The words of the listing, product page and empty cart that are not in the
// checkout language catalogue (English and Bangla), keyed by the store's
// language like lib/storefront-copy.ts. Both languages carry every key, so a
// Bangla store never mixes English into these parts.
import { storefrontLanguage, type StorefrontLanguage } from "./storefront-language";

export interface ShopCopy {
  description: {
    readMore: string;
    readLess: string;
    /** Read by assistive technology after the button's words: "about Women". */
    about: (name: string) => string;
  };
  product: {
    seeSimilar: string;
    /** The stock line beside the price; "sold out" is the checkout language's. */
    stock: { inStock: string; lowStock: string };
    showAllPhotos: (count: number) => string;
    zoomPhoto: string;
    /** One photo of a gallery list: "Zoom photo 2 of 4". */
    zoomPhotoOf: (position: number | string, total: number | string) => string;
    previousPhoto: string;
    nextPhoto: string;
    /** Where the phone gallery is, read out as it changes: "Photo 2 of 5" (placeholders allowed). */
    photoOf: (position: number | string, total: number | string) => string;
    /** The buy box's contact buttons (Business phone and WhatsApp). */
    contact: {
      /** The buttons' landmark name. */
      nav: string;
      call: string;
      /** The call button for assistive technology: "Call 01711-000000". */
      callNumber: (number: string) => string;
      whatsapp: string;
      whatsappLabel: string;
    };
  };
  compare: {
    title: string;
    /** The empty state when a product page can start a comparison. */
    emptyHow: string;
    /** The empty state when nothing can start one. */
    empty: string;
    continueShopping: string;
    description: string;
    /** The table's scroll region and its caption ("Specifications of A, B"). */
    region: string;
    caption: (names: string) => string;
    remove: string;
    /** A specification outside any group. */
    other: string;
    /** Read after a row whose values differ. */
    differs: string;
    notListed: string;
    noSpecs: string;
  };
  cart: {
    popularNow: string;
    shopByCategory: string;
    /** The heading over the lines on the page the order is placed from. */
    yourOrder: string;
    /** On to the form, where a long cart stands on a page of its own. */
    checkout: string;
    /** What few buyers need, each behind its own words: the field opens under them. */
    addEmail: string;
    addWhatsapp: string;
    addNote: string;
    haveCode: string;
    /** Said by a way to pay that can't pay this order. */
    notForThisOrder: string;
  };
  /** A landing page's order form when it cannot take this order (buyers get the product's page instead). */
  orderForm: {
    unavailable: string;
    /** The product itself is gone from the storefront: no page to send the buyer to. */
    productUnavailable: string;
    viewProduct: string;
    /** The button before the form knows the total: it places nothing. */
    seeTotal: string;
    /** On the review page: nothing is ordered yet, and `button` is what to press. */
    notPlaced: (button: string) => string;
    /** This form's checkout already placed an order: `button` places another. */
    alreadySent: (button: string) => string;
  };
}

const EN: ShopCopy = {
  description: {
    readMore: "Read more",
    readLess: "Read less",
    about: (name) => `about ${name}`,
  },
  product: {
    seeSimilar: "See similar items",
    stock: { inStock: "In stock", lowStock: "Low stock" },
    showAllPhotos: (count) => `Show all photos (${count})`,
    zoomPhoto: "Zoom photo",
    zoomPhotoOf: (position, total) => `Zoom photo ${position} of ${total}`,
    previousPhoto: "Previous photo",
    nextPhoto: "Next photo",
    photoOf: (position, total) => `Photo ${position} of ${total}`,
    contact: {
      nav: "Contact the store",
      call: "Call",
      callNumber: (number) => `Call ${number}`,
      whatsapp: "WhatsApp",
      whatsappLabel: "Contact on WhatsApp",
    },
  },
  compare: {
    title: "Compare products",
    emptyHow: "Nothing to compare yet. Open a product and use its “Compare with similar items” section to see products side by side.",
    empty: "Nothing to compare yet.",
    continueShopping: "Continue shopping",
    description: "Compare products side by side: prices and specifications.",
    region: "Product comparison",
    caption: (names) => `Specifications of ${names}`,
    remove: "Remove",
    other: "Other",
    differs: "(differs)",
    notListed: "Not listed",
    noSpecs: "These products have no specifications listed yet.",
  },
  cart: {
    popularNow: "Popular now",
    shopByCategory: "Shop by category",
    yourOrder: "Your order",
    checkout: "Check out",
    addEmail: "Get the receipt by email",
    addWhatsapp: "Add a WhatsApp number",
    addNote: "Add a note for the shop",
    haveCode: "Have a discount code?",
    notForThisOrder: "Can't be used for this order",
  },
  orderForm: {
    unavailable: "This product can't be ordered on this page right now. Its page has all its options and details.",
    productUnavailable: "This product isn't available right now.",
    viewProduct: "View product and options",
    seeTotal: "Check delivery and total",
    notPlaced: (button) => `Your order is not placed yet. Check it, then press “${button}” below.`,
    alreadySent: (button) => `An order was already sent from this form. Press “${button}” again only if you want another one.`,
  },
};

const BN: ShopCopy = {
  description: {
    readMore: "আরও পড়ুন",
    readLess: "কম দেখান",
    about: (name) => `${name} সম্পর্কে`,
  },
  product: {
    seeSimilar: "একই ধরনের পণ্য দেখুন",
    stock: { inStock: "স্টকে আছে", lowStock: "স্টক কম" },
    showAllPhotos: (count) => `সব ছবি দেখুন (${count})`,
    zoomPhoto: "ছবি বড় করুন",
    zoomPhotoOf: (position, total) => `${total}টির মধ্যে ${position} নম্বর ছবি বড় করুন`,
    previousPhoto: "আগের ছবি",
    nextPhoto: "পরের ছবি",
    photoOf: (position, total) => `${total}টির মধ্যে ${position} নম্বর ছবি`,
    contact: {
      nav: "দোকানের সাথে যোগাযোগ",
      call: "কল করুন",
      callNumber: (number) => `${number} নম্বরে কল করুন`,
      whatsapp: "WhatsApp",
      whatsappLabel: "WhatsApp-এ যোগাযোগ করুন",
    },
  },
  compare: {
    title: "পণ্য তুলনা",
    emptyHow: "এখনো তুলনা করার কিছু নেই। একটি পণ্য খুলে তার তুলনার অংশ থেকে পণ্যগুলো পাশাপাশি দেখুন।",
    empty: "এখনো তুলনা করার কিছু নেই।",
    continueShopping: "কেনাকাটা চালিয়ে যান",
    description: "পণ্যগুলো পাশাপাশি তুলনা করুন: দাম ও স্পেসিফিকেশন।",
    region: "পণ্যের তুলনা",
    caption: (names) => `${names}-এর স্পেসিফিকেশন`,
    remove: "সরান",
    other: "অন্যান্য",
    differs: "(আলাদা)",
    notListed: "দেওয়া নেই",
    noSpecs: "এই পণ্যগুলোর কোনো স্পেসিফিকেশন এখনো দেওয়া নেই।",
  },
  cart: {
    popularNow: "এখন জনপ্রিয়",
    shopByCategory: "ক্যাটাগরি অনুযায়ী কিনুন",
    yourOrder: "আপনার অর্ডার",
    checkout: "চেকআউট",
    addEmail: "ইমেইলে রসিদ নিন",
    addWhatsapp: "WhatsApp নম্বর দিন",
    addNote: "দোকানের জন্য নোট লিখুন",
    haveCode: "ডিসকাউন্ট কোড আছে?",
    notForThisOrder: "এই অর্ডারে ব্যবহার করা যাবে না",
  },
  orderForm: {
    unavailable: "এই পণ্যটি এখন এই পেজ থেকে অর্ডার করা যাচ্ছে না। পণ্যের পেজে এর সব অপশন ও বিস্তারিত আছে।",
    productUnavailable: "এই পণ্যটি এখন পাওয়া যাচ্ছে না।",
    viewProduct: "পণ্য ও অপশন দেখুন",
    seeTotal: "ডেলিভারি চার্জ ও মোট দেখুন",
    notPlaced: (button) => `আপনার অর্ডার এখনো দেওয়া হয়নি। সব দেখে নিয়ে নিচের “${button}” বোতামে চাপুন।`,
    alreadySent: (button) => `এই ফর্ম থেকে আগেই একটি অর্ডার পাঠানো হয়েছে। আরেকটি অর্ডার চাইলে তবেই আবার “${button}” বোতামে চাপুন।`,
  },
};

export function shopCopy(language: StorefrontLanguage | string | null | undefined): ShopCopy {
  return (language === "bn" || storefrontLanguage(language) === "bn") ? BN : EN;
}

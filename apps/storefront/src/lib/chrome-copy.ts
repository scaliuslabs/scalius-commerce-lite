// The storefront chrome's own words (header, menus, drawers, footer) in
// English and Bangla. `storefront-copy.ts` carries this catalogue as its
// `chrome` entry; the language-parity test fails when one language lacks a
// key. Whole phrases take their parts as arguments ("Call {phone}"), never
// concatenated, so Bangla word order and right-to-left pages read correctly.

export interface ChromeCopy {
  skipToContent: string;
  /** The close button of a box an app floats in (components/apps/AppFloat.astro). */
  close: string;
  home: string;
  header: {
    openMenu: string;
    /** The note after "Add to cart", and its way to the cart. */
    added: string;
    /** On the button itself, which may be half a phone wide: shorter than "Add to cart". */
    addedShort: string;
    goToCart: string;
    closeMenu: string;
    search: string;
    searchProducts: string;
    account: string;
    cart: string;
    call: (phone: string) => string;
    /** The one button that starts a talk with the shop. */
    ask: string;
    /** Where is my order: beside the account on a computer. */
    track: string;
    clearSearch: string;
    /** The colour switch's one name; the switch is pressed while dark colours show. */
    darkColors: string;
  };
  nav: {
    main: string;
    menu: string;
    allCategories: string;
    categories: string;
    trackOrder: string;
    social: string;
    /** The first row of a department's level: "All Shoes". */
    allOf: (title: string) => string;
  };
  tabs: {
    label: string;
    home: string;
    categories: string;
    offers: string;
    compare: string;
    search: string;
    cart: string;
    account: string;
  };
  footer: {
    callUsLabel: string;
    mail: string;
    whatsapp: string;
    support: string;
    policies: string;
    storePolicies: string;
    footerLinks: string;
    storeDirectory: string;
    aboutStore: (name: string) => string;
    about: string;
    trackOrder: string;
    call: (phone: string) => string;
    rights: (year: string, name: string) => string;
    rightsNoName: (year: string) => string;
    social: string;
  };
}

export const CHROME_EN: ChromeCopy = {
  skipToContent: "Skip to content",
  close: "Close",
  home: "Home",
  header: {
    openMenu: "Open menu", added: "Added to your cart", addedShort: "Added", goToCart: "Go to cart",
    closeMenu: "Close menu",
    search: "Search",
    searchProducts: "Search products",
    account: "Account",
    cart: "Cart",
    call: (phone) => `Call ${phone}`,
    ask: "Ask us",
    track: "Track",
    clearSearch: "Clear the search",
    darkColors: "Dark mode",
  },
  nav: {
    main: "Main navigation",
    menu: "Menu",
    allCategories: "All categories",
    categories: "Categories",
    trackOrder: "Track your order",
    social: "Social",
    allOf: (title) => `All ${title}`,
  },
  tabs: {
    label: "Shortcuts",
    home: "Home",
    categories: "Categories",
    offers: "Offers",
    compare: "Compare",
    search: "Search",
    cart: "Cart",
    account: "Account",
  },
  footer: {
    callUsLabel: "Call us",
    mail: "E-mail",
    whatsapp: "WhatsApp",
    support: "Support",
    policies: "Policies",
    storePolicies: "Store policies",
    footerLinks: "Footer",
    storeDirectory: "Store directory",
    aboutStore: (name) => `About ${name}`,
    about: "About",
    trackOrder: "Track your order",
    call: (phone) => `Call ${phone}`,
    rights: (year, name) => `© ${year} ${name}`,
    rightsNoName: (year) => `© ${year}. All rights reserved.`,
    social: "Social",
  },
};

export const CHROME_BN: ChromeCopy = {
  skipToContent: "মূল অংশে যান",
  close: "বন্ধ করুন",
  home: "হোম",
  header: {
    openMenu: "মেনু খুলুন", added: "কার্টে যোগ হয়েছে", addedShort: "যোগ হয়েছে", goToCart: "কার্টে যান",
    closeMenu: "মেনু বন্ধ করুন",
    search: "খুঁজুন",
    searchProducts: "পণ্য খুঁজুন",
    account: "অ্যাকাউন্ট",
    cart: "কার্ট",
    call: (phone) => `${phone} নম্বরে কল করুন`,
    ask: "জিজ্ঞেস করুন",
    track: "ট্র্যাক",
    clearSearch: "খোঁজা মুছুন",
    darkColors: "ডার্ক মোড",
  },
  nav: {
    main: "প্রধান মেনু",
    menu: "মেনু",
    allCategories: "সব ক্যাটাগরি",
    categories: "ক্যাটাগরি",
    trackOrder: "অর্ডার ট্র্যাক করুন",
    social: "সোশ্যাল",
    allOf: (title) => `সব ${title}`,
  },
  tabs: {
    label: "শর্টকাট",
    home: "হোম",
    categories: "ক্যাটাগরি",
    offers: "অফার",
    compare: "তুলনা",
    search: "খুঁজুন",
    cart: "কার্ট",
    account: "অ্যাকাউন্ট",
  },
  footer: {
    callUsLabel: "কল করুন",
    mail: "ই-মেইল",
    whatsapp: "হোয়াটসঅ্যাপ",
    support: "সাপোর্ট",
    policies: "নীতিমালা",
    storePolicies: "স্টোরের নীতিমালা",
    footerLinks: "ফুটার",
    storeDirectory: "স্টোরের তালিকা",
    aboutStore: (name) => `${name} সম্পর্কে`,
    about: "পরিচিতি",
    trackOrder: "অর্ডার ট্র্যাক করুন",
    call: (phone) => `${phone} নম্বরে কল করুন`,
    rights: (year, name) => `© ${year} ${name}`,
    rightsNoName: (year) => `© ${year}। সর্বস্বত্ব সংরক্ষিত।`,
    social: "সোশ্যাল",
  },
};

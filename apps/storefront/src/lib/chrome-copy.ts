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
    callUs: string;
    callUsLabel: string;
    mail: string;
    messageUs: string;
    whatsapp: string;
    visitUs: string;
    support: string;
    stayConnected: string;
    policies: string;
    storePolicies: string;
    footerLinks: string;
    storeDirectory: string;
    customerCare: string;
    contactUs: string;
    aboutStore: (name: string) => string;
    about: string;
    hotline: string;
    trackOrder: string;
    backToTop: string;
    call: (phone: string) => string;
    showMoreLinks: (count: string, title: string) => string;
    hideExtraLinks: (title: string) => string;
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
    openMenu: "Open menu",
    closeMenu: "Close menu",
    search: "Search",
    searchProducts: "Search products",
    account: "Account",
    cart: "Cart",
    call: (phone) => `Call ${phone}`,
    ask: "Ask us",
    track: "Track",
    clearSearch: "Clear the search",
    darkColors: "Dark colours",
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
    callUs: "Call us:",
    callUsLabel: "Call us",
    mail: "E-mail",
    messageUs: "Message us",
    whatsapp: "WhatsApp",
    visitUs: "Visit us",
    support: "Support",
    stayConnected: "Stay connected",
    policies: "Policies",
    storePolicies: "Store policies",
    footerLinks: "Footer",
    storeDirectory: "Store directory",
    customerCare: "Customer care",
    contactUs: "Contact us",
    aboutStore: (name) => `About ${name}`,
    about: "About",
    hotline: "For any help, call us",
    trackOrder: "Track your order",
    backToTop: "Back to top",
    call: (phone) => `Call ${phone}`,
    showMoreLinks: (count, title) => `Show ${count} more ${title} links`,
    hideExtraLinks: (title) => `Hide extra ${title} links`,
    rights: (year, name) => `© ${year} ${name}. All rights reserved.`,
    rightsNoName: (year) => `© ${year}. All rights reserved.`,
    social: "Social",
  },
};

export const CHROME_BN: ChromeCopy = {
  skipToContent: "মূল অংশে যান",
  close: "বন্ধ করুন",
  home: "হোম",
  header: {
    openMenu: "মেনু খুলুন",
    closeMenu: "মেনু বন্ধ করুন",
    search: "খুঁজুন",
    searchProducts: "পণ্য খুঁজুন",
    account: "অ্যাকাউন্ট",
    cart: "কার্ট",
    call: (phone) => `${phone} নম্বরে কল করুন`,
    ask: "জিজ্ঞেস করুন",
    track: "ট্র্যাক",
    clearSearch: "খোঁজা মুছুন",
    darkColors: "গাঢ় রং",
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
    callUs: "কল করুন:",
    callUsLabel: "কল করুন",
    mail: "ই-মেইল",
    messageUs: "মেসেজ করুন",
    whatsapp: "হোয়াটসঅ্যাপ",
    visitUs: "আমাদের ঠিকানা",
    support: "সাপোর্ট",
    stayConnected: "যোগাযোগ রাখুন",
    policies: "নীতিমালা",
    storePolicies: "স্টোরের নীতিমালা",
    footerLinks: "ফুটার",
    storeDirectory: "স্টোরের তালিকা",
    customerCare: "কাস্টমার কেয়ার",
    contactUs: "যোগাযোগ করুন",
    aboutStore: (name) => `${name} সম্পর্কে`,
    about: "পরিচিতি",
    hotline: "যেকোনো সাহায্যে কল করুন",
    trackOrder: "অর্ডার ট্র্যাক করুন",
    backToTop: "উপরে ফিরে যান",
    call: (phone) => `${phone} নম্বরে কল করুন`,
    showMoreLinks: (count, title) => `${title}-এর আরও ${count}টি লিংক দেখুন`,
    hideExtraLinks: (title) => `${title}-এর বাড়তি লিংক লুকান`,
    rights: (year, name) => `© ${year} ${name}। সর্বস্বত্ব সংরক্ষিত।`,
    rightsNoName: (year) => `© ${year}। সর্বস্বত্ব সংরক্ষিত।`,
    social: "সোশ্যাল",
  },
};

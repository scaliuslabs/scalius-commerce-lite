// The words of the catalog pages (listings, search, the category directory,
// breadcrumbs and the product page's own controls) that are not in the
// checkout language catalogue, keyed by the store's language like
// lib/storefront-copy.ts. Both languages carry every key (the test fails
// otherwise), so a Bangla store never mixes English into these pages.
// Counts and amounts arrive formatted in the page's digits (formatCount,
// formatMoney); these functions only place them in words.
import { storefrontLanguage, type StorefrontLanguage } from "./storefront-language";

type Count = string | number;

export interface CatalogCopy {
  breadcrumb: { label: string; home: string };
  directory: {
    title: string;
    description: (names: string, more: boolean) => string;
    emptyDescription: string;
    counts: (categories: Count) => string;
    departments: string;
    empty: string;
    browseAll: string;
    truncated: string;
  };
  search: {
    resultsTitle: string;
    allProducts: string;
    searchProducts: string;
    /** "Search results for “linen”" (the query arrives without quotes). */
    resultsFor: (query: string) => string;
    /** "12 results for “linen”". */
    countFor: (count: string, query: string) => string;
    results: (count: string, one: boolean) => string;
    page: (page: Count) => string;
    describeAll: string;
    noExact: (query: string) => string;
    showingFor: string;
    noResultsFor: (query: string) => string;
    noMatching: string;
    tryFewerFilters: string;
    trySpelling: string;
    emptyStore: string;
    showAllFor: (query: string) => string;
    removeFilters: string;
    browseCategories: string;
    browseAll: string;
    chip: (query: string) => string;
  };
  /** Where a page has nothing to show (components/catalog/NothingHere.astro). */
  nothing: {
    search: (query: string) => string;
    searchText: string;
    filters: string;
    filtersText: string;
    clear: string;
    listing: string;
    listingText: string;
    /** The shop is asked for what it does not show, and in which words. */
    ask: string;
    wanted: (query: string) => string;
    /** A word the shop corrected: what was typed, what is shown. */
    corrected: (query: string, shown: string) => string;
    categories: string;
    find: string;
    go: string;
  };
  listing: {
    /** "12 products". */
    products: (count: string, one: boolean) => string;
    searchCategory: string;
    searchCollection: string;
    /** "Search Aarong": a brand's own listing. */
    searchIn: (name: string) => string;
    filters: string;
    filter: string;
    closeFilters: string;
    /** Read after a filter count: "2 applied". */
    applied: string;
    productFilters: string;
    popularFilters: string;
    quickFilters: string;
    categories: string;
    subCategories: string;
    all: string;
    moreFrom: (name: string) => string;
    thisListing: string;
    showPrevious: string;
    choices: (name: string) => string;
    about: (name: string) => string;
    guide: (name: string) => string;
    browseIn: (name: string) => string;
    /** The meta description of a listing the merchant has not described: "Shop Shoes." / "Shop Shoes: A, B and C." */
    metaShop: (name: string, list: string | null) => string;
    /** Some of the listing's products, then more: "A, B and more". */
    metaAndMore: (shown: string) => string;
    emptyTitle: string;
    emptyFiltered: string;
    emptyDescription: string;
    clearFilters: string;
    browseProducts: string;
  };
  sort: {
    sortProducts: string;
    perPage: string;
    sortBy: string;
    show: string;
    bestMatch: string;
    latest: string;
    featured: string;
    priceLowHigh: string;
    priceHighLow: string;
    nameAZ: string;
    nameZA: string;
    biggestDiscount: string;
    topRated: string;
    bestSelling: string;
  };
  view: { showAs: string; pictures: string; rows: string };
  paging: {
    label: string;
    previous: string;
    next: string;
    page: (page: Count) => string;
    of: (total: Count) => string;
    /** "Show 24 more". */
    more: (count: string) => string;
    loading: string;
    /** "24 of 58". */
    progress: (shown: string, total: string) => string;
    /** The line is gone: under the button, which stays. */
    failed: string;
  };
  filters: {
    /** The store's own facets, which the API names in English; every other facet is the merchant's words. */
    brand: string;
    category: string;
    availability: string;
    inStockOnly: string;
    onSale: string;
    freeDelivery: string;
    inStock: string;
    customerRating: string;
    andUp: string;
    starsAndUp: (stars: Count) => string;
    anyRating: string;
    price: string;
    minimumPrice: string;
    maximumPrice: string;
    minPrice: string;
    maxPrice: string;
    from: string;
    to: string;
    go: string;
    apply: (name: string) => string;
    applyPrice: string;
    under: (amount: string) => string;
    over: (amount: string) => string;
    upTo: (amount: string) => string;
    fromAmount: (amount: string) => string;
    seeMore: (count: Count) => string;
    seeLess: string;
    searchIn: (name: string) => string;
    noMatches: string;
    allFilters: string;
    moreFilters: string;
    clearAll: string;
    applyFilters: string;
    /** Read after a count: ", 2 selected". */
    selected: (count: Count) => string;
    /** The phone sheet's button: "Show 12 products". */
    showProducts: (count: string, one: boolean) => string;
    showProductsPlain: string;
    noMatchingProducts: string;
    filterBy: string;
    appliedFilters: string;
    remove: (label: string) => string;
  };
  product: {
    increaseQuantity: string;
    decreaseQuantity: string;
    /** The legend of an app's ways to buy (a subscription) beside a one-time purchase. */
    purchaseOptions: string;
    oneTimePurchase: string;
    /** With several apps' options, each app's own "none" choice (its legend is the app's name). */
    purchaseOptionNone: string;
    /** Under an app's option: its price is set at checkout. */
    purchaseOptionPrice: string;
    zoom: string;
    zoomedView: (name: string) => string;
    zoomedImage: string;
    imageZoom: string;
    closeZoom: string;
    zoomHint: string;
    /** The gallery's thumbnail rails and photo list. */
    media: string;
    scrollMediaUp: string;
    scrollMediaDown: string;
    /** A thumbnail: its position (in the page's digits) and the merchant's words for the photo. */
    viewImage: (position: string, name: string) => string;
    playVideo: (position: string, name: string) => string;
    /** A video thumbnail's badge. */
    video: string;
    sections: string;
    description: string;
    details: string;
    reviews: string;
    keyFeatures: string;
    similar: string;
    top: string;
    deliveryFacts: string;
    /** An option value's name for screen readers ("Colour: Black"). */
    optionValue: (option: string, value: string) => string;
    /** A sold-out option value (still choosable, like Dawn's). */
    optionSoldOut: (option: string, value: string) => string;
    /** A value with no SKU beside the other choices. */
    optionUnavailable: (option: string, value: string) => string;
    /** Announced when a value is chosen. */
    optionSelected: (value: string) => string;
    /** Add to cart with a set of choices no SKU has. */
    combinationUnavailable: string;
    /** More apps' ways to buy were chosen than one line holds. */
    purchaseOptionsLimit: (max: string) => string;
    /** The tab list's scroll buttons and its landmark name. */
    previousTabs: string;
    moreTabs: string;
    information: string;
    brand: string;
    /** "EMI on card payment, from ৳1,250/month" (`monthly` already formatted). */
    emi: (monthly: string) => string;
    compareSimilar: string;
    compareThese: string;
    storePolicies: string;
    recentlyViewed: string;
    /** A kit (a SKU made of other SKUs) and the offers placed under a page's own. */
    kit: {
      /** The heading of the offers placed under the page's own. */
      moreOffers: string;
      /** The contents disclosure: "What's included (3 items)" (`count` in the page's digits). */
      included: (count: string, one: boolean) => string;
      /** An item's quantity in a kit: "Qty 2". */
      quantity: (count: string) => string;
      /** The items' price bought separately (`amount` formatted). */
      worth: (amount: string) => string;
      /** The saving: "Save ৳1,755 (43%)". */
      save: (amount: string, percent: string) => string;
      /** Items withheld because they are not for sale: "1 item is unavailable". */
      unavailable: (count: string, one: boolean) => string;
      /** The link to a kit's own page for the items a summary leaves out: "See all 12 items". */
      seeAll: (count: string) => string;
      /** An offer whose product asks for inputs first: a link to its page. */
      chooseOptions: string;
      /** How an item reaches the buyer (`STOREFRONT_KIT_DELIVERY_KINDS`). */
      delivery: { physical: string; service: string; digital_key: string; digital_file: string };
    };
    /** Why a quick buy came back to the product page (`?error=`). */
    quickBuy: {
      productUnavailable: string;
      variantRequired: string;
      variantNotFound: string;
      outOfStock: string;
      invalidQuantity: string;
      quantityUnavailable: string;
      priceChanged: string;
      purchaseOptionUnavailable: string;
      /** Two apps' options the buyer chose both price the item. */
      purchaseOptionsConflict: string;
      validationUnavailable: string;
      processingFailed: string;
    };
  };
  delivery: {
    free: string;
    freeDelivery: string;
    freeDetail: string;
    calculated: string;
    calculatedDetail: string;
    freeInSomeAreas: string;
    from: (amount: string) => string;
    dependsOnArea: string;
    freeOver: (amount: string) => string;
    freeOverLower: (amount: string) => string;
    single: (fee: string) => string;
    range: (min: string, max: string) => string;
    method: (name: string, fee: string) => string;
    pickupFrom: (amount: string) => string;
    pickupPoints: (count: string) => string;
    cashOnDelivery: string;
    /** Theme editor preview only: the merchant's step when no delivery or pickup option reaches the page's buyers. */
    setupHint: string;
    payOnService: string;
    payAdvance: string;
    payOnArrival: string;
    finalSale: string;
    returnsAccepted: string;
    dayReturns: (days: string) => string;
    noReturns: string;
    freeReturn: string;
    buyerPaysReturn: string;
  };
}

const EN: CatalogCopy = {
  breadcrumb: { label: "Breadcrumb", home: "Home" },
  directory: {
    title: "All categories",
    description: (names, more) => `Shop ${names}${more ? " and more" : ""}.`,
    emptyDescription: "Browse every category in the store.",
    counts: (categories) => `${categories} categories`,
    departments: "Categories",
    empty: "No categories yet.",
    browseAll: "Browse all products",
    truncated: "Deeper categories are listed on each category's page.",
  },
  search: {
    resultsTitle: "Search results",
    allProducts: "All products",
    searchProducts: "Search products",
    resultsFor: (query) => `Search results for “${query}”`,
    countFor: (count, query) => `${count} for “${query}”`,
    results: (count, one) => `${count} ${one ? "result" : "results"}`,
    page: (page) => ` – Page ${page}`,
    describeAll: "Explore our full collection of products.",
    noExact: (query) => `No exact results for “${query}”.`,
    showingFor: "Showing results for",
    noResultsFor: (query) => `No results for “${query}”`,
    noMatching: "No matching products",
    tryFewerFilters: "Try removing a filter or widening the price range.",
    trySpelling: "Check the spelling, use fewer words, or try a more general word.",
    emptyStore: "This store does not have any products available yet.",
    showAllFor: (query) => `Show all results for “${query}”`,
    removeFilters: "Remove filters",
    browseCategories: "Browse categories",
    browseAll: "Browse all products",
    chip: (query) => `Search: “${query}”`,
  },
  nothing: {
    search: (query) => `Nothing found for “${query}”`,
    searchText: "Try another word, or look here.",
    filters: "Nothing fits all of these at once",
    filtersText: "Take one of them off, or all.",
    clear: "Clear all",
    listing: "Nothing here right now",
    listingText: "Look here instead.",
    ask: "Ask us for it",
    wanted: (query) => `Do you have “${query}”?`,
    corrected: (query, shown) => `Nothing for “${query}”, so this is “${shown}”.`,
    categories: "Categories",
    find: "Search products",
    go: "Search",
  },
  listing: {
    products: (count, one) => `${count} ${one ? "product" : "products"}`,
    searchCategory: "Search this category",
    searchCollection: "Search this collection",
    searchIn: (name) => `Search ${name}`,
    filters: "Filters",
    filter: "Filter",
    closeFilters: "Close filters",
    applied: "applied",
    productFilters: "Product filters",
    popularFilters: "Popular filters",
    quickFilters: "Quick filters",
    categories: "Categories",
    subCategories: "Sub-categories",
    all: "All",
    moreFrom: (name) => `More from ${name}`,
    thisListing: "this listing",
    showPrevious: "Show previous products",
    choices: (name) => `${name} choices`,
    about: (name) => `About ${name}`,
    guide: (name) => `${name} guide`,
    browseIn: (name) => `Browse products in ${name}`,
    metaShop: (name, list) => (list ? `Shop ${name}: ${list}.` : `Shop ${name}.`),
    metaAndMore: (shown) => `${shown} and more`,
    emptyTitle: "No products yet",
    emptyFiltered: "Try fewer filters or a broader price range.",
    emptyDescription: "Explore the rest of the catalogue.",
    clearFilters: "Clear filters",
    browseProducts: "Browse products",
  },
  sort: {
    sortProducts: "Sort products",
    perPage: "Products per page",
    sortBy: "Sort by:",
    show: "Show:",
    bestMatch: "Best match",
    latest: "Newest",
    featured: "Featured",
    priceLowHigh: "Price, low to high",
    priceHighLow: "Price, high to low",
    nameAZ: "Name: A to Z",
    nameZA: "Name: Z to A",
    biggestDiscount: "Biggest discount",
    topRated: "Top rated",
    bestSelling: "Best selling",
  },
  view: { showAs: "Show products as", pictures: "Pictures", rows: "Rows" },
  paging: {
    label: "Pagination",
    previous: "Previous page",
    next: "Next page",
    page: (page) => `Page ${page}`,
    of: (total) => `of ${total}`,
    more: (count) => `Show ${count} more`,
    loading: "Loading…",
    progress: (shown, total) => `${shown} of ${total}`,
    failed: "No connection. Try again.",
  },
  filters: {
    brand: "Brand",
    category: "Category",
    availability: "Availability",
    inStockOnly: "Exclude out of stock",
    onSale: "On sale",
    freeDelivery: "Free delivery",
    inStock: "In stock",
    customerRating: "Customer rating",
    andUp: "& up",
    starsAndUp: (stars) => `${stars} stars and up`,
    anyRating: "Any rating",
    price: "Price",
    minimumPrice: "Minimum price",
    maximumPrice: "Maximum price",
    minPrice: "Min price",
    maxPrice: "Max price",
    from: "From",
    to: "To",
    go: "Go",
    apply: (name) => `(apply ${name})`,
    applyPrice: "(apply price)",
    under: (amount) => `Under ${amount}`,
    over: (amount) => `Over ${amount}`,
    upTo: (amount) => `Up to ${amount}`,
    fromAmount: (amount) => `From ${amount}`,
    seeMore: (count) => `See more (${count})`,
    seeLess: "See less",
    searchIn: (name) => `Search ${name}`,
    noMatches: "No matches",
    allFilters: "All filters",
    moreFilters: "More filters",
    clearAll: "Clear all",
    applyFilters: "Apply filters",
    selected: (count) => `, ${count} selected`,
    showProducts: (count, one) => `Show ${count} ${one ? "product" : "products"}`,
    showProductsPlain: "Show products",
    noMatchingProducts: "No matching products",
    filterBy: "Filter by",
    appliedFilters: "Applied filters",
    remove: (label) => `Remove ${label} filter`,
  },
  product: {
    increaseQuantity: "Increase quantity",
    decreaseQuantity: "Decrease quantity",
    purchaseOptions: "How to buy",
    oneTimePurchase: "One-time purchase",
    purchaseOptionNone: "None",
    purchaseOptionPrice: "Price shown in your cart",
    zoom: "Zoom",
    zoomedView: (name) => `${name} — zoomed view`,
    zoomedImage: "Zoomed product image",
    imageZoom: "Product image zoom",
    closeZoom: "Close image zoom",
    zoomHint: "Double tap to zoom • Drag to pan",
    media: "Product media",
    scrollMediaUp: "Scroll product media up",
    scrollMediaDown: "Scroll product media down",
    viewImage: (position, name) => `View image ${position}: ${name}`,
    playVideo: (position, name) => `Play video ${position}: ${name}`,
    video: "Video",
    optionValue: (option, value) => `${option}: ${value}`,
    optionSoldOut: (option, value) => `${option}: ${value}. Sold out.`,
    optionUnavailable: (option, value) => `${option}: ${value}. Not available with the current selection.`,
    optionSelected: (value) => `${value} selected.`,
    combinationUnavailable: "That combination of options isn't available.",
    purchaseOptionsLimit: (max) => `Choose at most ${max} of these ways to buy this item together.`,
    previousTabs: "Previous tabs",
    moreTabs: "More tabs",
    information: "Product information",
    brand: "Brand",
    emi: (monthly) => `EMI on card payment, from ${monthly}/month`,
    compareSimilar: "Compare with similar items",
    compareThese: "Compare these with this item",
    storePolicies: "Store policies",
    recentlyViewed: "Recently viewed",
    kit: {
      moreOffers: "More offers",
      included: (count, one) => `What's included (${count} ${one ? "item" : "items"})`,
      quantity: (count) => `Qty ${count}`,
      worth: (amount) => `${amount} bought separately`,
      save: (amount, percent) => `Save ${amount} (${percent}%)`,
      unavailable: (count, one) => `${count} ${one ? "item is" : "items are"} unavailable`,
      seeAll: (count) => `See all ${count} items`,
      chooseOptions: "Choose options",
      delivery: {
        physical: "Delivered or picked up",
        service: "A service: nothing to deliver",
        digital_key: "Licence key after payment",
        digital_file: "Download after payment",
      },
    },
    quickBuy: {
      productUnavailable: "This item is not available right now.",
      variantRequired: "Please choose an available option before buying.",
      variantNotFound: "That option is no longer available. Please choose another option.",
      outOfStock: "This item is out of stock right now.",
      invalidQuantity: "Please choose a valid quantity.",
      quantityUnavailable: "The requested quantity is not available. Please lower the quantity.",
      priceChanged: "This item's price changed. Please review it before buying.",
      purchaseOptionUnavailable: "That way of buying this item is not offered any more. Please choose another.",
      purchaseOptionsConflict: "These ways of buying this item can't be combined. Please choose one of them.",
      validationUnavailable: "We could not refresh this item. Please try again.",
      processingFailed: "We could not prepare this item. Please try again.",
    },
    sections: "Product sections",
    description: "Description",
    details: "Details",
    reviews: "Reviews",
    keyFeatures: "Key features",
    similar: "Similar",
    top: "Top",
    deliveryFacts: "Delivery, payment and returns",
  },
  delivery: {
    free: "free",
    freeDelivery: "Free delivery",
    freeDetail: "Delivery of this item is free. Other items in the order pay their own delivery.",
    calculated: "Delivery calculated at checkout",
    calculatedDetail: "Price depends on your address and order.",
    freeInSomeAreas: "Free delivery in some areas",
    from: (amount) => `Delivery from ${amount}`,
    dependsOnArea: "Price depends on your area",
    freeOver: (amount) => `Free over ${amount}`,
    freeOverLower: (amount) => `free over ${amount}`,
    single: (fee) => `Delivery ${fee}`,
    range: (min, max) => `Delivery ${min}–${max}`,
    method: (name, fee) => `${name} ${fee}`,
    pickupFrom: (amount) => `from ${amount}`,
    pickupPoints: (count) => `${count} pickup points`,
    cashOnDelivery: "Cash on delivery",
    setupHint: "Store setup: add a delivery zone with a rate for this market's countries (Settings › Shipping and delivery), or a pickup location, so buyers can order.",
    payOnService: "Pay on service",
    payAdvance: "Pay a small advance online, the rest on delivery.",
    payOnArrival: "Pay when your order arrives.",
    finalSale: "Final sale",
    returnsAccepted: "Returns accepted",
    dayReturns: (days) => `${days}-day returns`,
    noReturns: "Returns are not accepted.",
    freeReturn: "Returning an item is free.",
    buyerPaysReturn: "You pay to send a return back.",
  },
};

const BN: CatalogCopy = {
  breadcrumb: { label: "পেজের পথ", home: "হোম" },
  directory: {
    title: "সব ক্যাটাগরি",
    description: (names, more) => `${names}${more ? " এবং আরও" : ""} কিনুন।`,
    emptyDescription: "স্টোরের সব ক্যাটাগরি দেখুন।",
    counts: (categories) => `${categories}টি ক্যাটাগরি`,
    departments: "ক্যাটাগরি",
    empty: "এখনো কোনো ক্যাটাগরি নেই।",
    browseAll: "সব পণ্য দেখুন",
    truncated: "আরও ভেতরের ক্যাটাগরি প্রতিটি ক্যাটাগরির পেজে আছে।",
  },
  search: {
    resultsTitle: "খোঁজের ফলাফল",
    allProducts: "সব পণ্য",
    searchProducts: "পণ্য খুঁজুন",
    resultsFor: (query) => `“${query}”-এর খোঁজের ফলাফল`,
    countFor: (count, query) => `“${query}”-এর জন্য ${count}`,
    results: (count) => `${count}টি ফলাফল`,
    page: (page) => ` – পেজ ${page}`,
    describeAll: "আমাদের সব পণ্য দেখুন।",
    noExact: (query) => `“${query}”-এর হুবহু কোনো ফলাফল নেই।`,
    showingFor: "যার ফলাফল দেখানো হচ্ছে:",
    noResultsFor: (query) => `“${query}”-এর কোনো ফলাফল নেই`,
    noMatching: "কোনো পণ্য মেলেনি",
    tryFewerFilters: "একটি ফিল্টার সরিয়ে বা দামের সীমা বাড়িয়ে দেখুন।",
    trySpelling: "বানান দেখুন, কম শব্দ লিখুন, বা আরও সাধারণ একটি শব্দ দিয়ে খুঁজুন।",
    emptyStore: "এই স্টোরে এখনো কোনো পণ্য নেই।",
    showAllFor: (query) => `“${query}”-এর সব ফলাফল দেখুন`,
    removeFilters: "ফিল্টার সরান",
    browseCategories: "ক্যাটাগরি দেখুন",
    browseAll: "সব পণ্য দেখুন",
    chip: (query) => `খোঁজ: “${query}”`,
  },
  nothing: {
    search: (query) => `“${query}”-এর কিছু পাওয়া যায়নি`,
    searchText: "অন্য শব্দে খুঁজুন, বা এখানে দেখুন।",
    filters: "সবগুলো একসাথে মেলে এমন কিছু নেই",
    filtersText: "একটি সরান, বা সবগুলো।",
    clear: "সব মুছুন",
    listing: "এখানে এখন কিছু নেই",
    listingText: "এর বদলে এখানে দেখুন।",
    ask: "আমাদের জিজ্ঞেস করুন",
    wanted: (query) => `আপনাদের কাছে “${query}” আছে?`,
    corrected: (query, shown) => `“${query}”-এর কিছু নেই, তাই “${shown}” দেখানো হচ্ছে।`,
    categories: "ক্যাটাগরি",
    find: "পণ্য খুঁজুন",
    go: "খুঁজুন",
  },
  listing: {
    products: (count) => `${count}টি পণ্য`,
    searchCategory: "এই ক্যাটাগরিতে খুঁজুন",
    searchCollection: "এই কালেকশনে খুঁজুন",
    searchIn: (name) => `${name}-এ খুঁজুন`,
    filters: "ফিল্টার",
    filter: "ফিল্টার",
    closeFilters: "ফিল্টার বন্ধ করুন",
    applied: "টি চালু",
    productFilters: "পণ্যের ফিল্টার",
    popularFilters: "জনপ্রিয় ফিল্টার",
    quickFilters: "দ্রুত ফিল্টার",
    categories: "ক্যাটাগরি",
    subCategories: "সাব-ক্যাটাগরি",
    all: "সব",
    moreFrom: (name) => `${name} থেকে আরও`,
    thisListing: "এই তালিকা",
    showPrevious: "আগের পণ্যগুলো দেখুন",
    choices: (name) => `${name}-এর বিকল্প`,
    about: (name) => `${name} সম্পর্কে`,
    guide: (name) => `${name} গাইড`,
    browseIn: (name) => `${name}-এর পণ্য দেখুন`,
    metaShop: (name, list) => (list ? `${name} কিনুন: ${list}।` : `${name} কিনুন।`),
    metaAndMore: (shown) => `${shown} ও আরও অনেক কিছু`,
    emptyTitle: "এখনো কোনো পণ্য নেই",
    emptyFiltered: "কম ফিল্টার বা আরও বড় দামের সীমা দিয়ে দেখুন।",
    emptyDescription: "স্টোরের বাকি পণ্যগুলো দেখুন।",
    clearFilters: "ফিল্টার মুছুন",
    browseProducts: "পণ্য দেখুন",
  },
  sort: {
    sortProducts: "পণ্য সাজান",
    perPage: "প্রতি পেজে পণ্য",
    sortBy: "সাজান:",
    show: "দেখান:",
    bestMatch: "সবচেয়ে মানানসই",
    latest: "নতুন",
    featured: "বাছাই করা",
    priceLowHigh: "দাম: কম থেকে বেশি",
    priceHighLow: "দাম: বেশি থেকে কম",
    nameAZ: "নাম: ক থেকে হ",
    nameZA: "নাম: হ থেকে ক",
    biggestDiscount: "সবচেয়ে বেশি ছাড়",
    topRated: "সেরা রেটিং",
    bestSelling: "সবচেয়ে বেশি বিক্রি",
  },
  view: { showAs: "পণ্য যেভাবে দেখাবে", pictures: "ছবি", rows: "সারি" },
  paging: {
    label: "পেজ",
    previous: "আগের পেজ",
    next: "পরের পেজ",
    page: (page) => `পেজ ${page}`,
    of: (total) => `মোট ${total}`,
    more: (count) => `আরও ${count}টি দেখুন`,
    loading: "লোড হচ্ছে…",
    progress: (shown, total) => `${total}টির মধ্যে ${shown}টি`,
    failed: "সংযোগ নেই। আবার চেষ্টা করুন।",
  },
  filters: {
    brand: "ব্র্যান্ড",
    category: "ক্যাটাগরি",
    availability: "প্রাপ্যতা",
    inStockOnly: "স্টকে নেই এমন বাদ দিন",
    onSale: "ছাড়ে আছে",
    freeDelivery: "ফ্রি ডেলিভারি",
    inStock: "স্টকে আছে",
    customerRating: "কাস্টমারদের রেটিং",
    andUp: "ও তার বেশি",
    starsAndUp: (stars) => `${stars} স্টার ও তার বেশি`,
    anyRating: "যেকোনো রেটিং",
    price: "দাম",
    minimumPrice: "সর্বনিম্ন দাম",
    maximumPrice: "সর্বোচ্চ দাম",
    minPrice: "সর্বনিম্ন দাম",
    maxPrice: "সর্বোচ্চ দাম",
    from: "সর্বনিম্ন",
    to: "সর্বোচ্চ",
    go: "যান",
    apply: (name) => `(${name} প্রয়োগ করুন)`,
    applyPrice: "(দাম প্রয়োগ করুন)",
    under: (amount) => `${amount} এর নিচে`,
    over: (amount) => `${amount} এর বেশি`,
    upTo: (amount) => `${amount} পর্যন্ত`,
    fromAmount: (amount) => `${amount} থেকে`,
    seeMore: (count) => `আরও দেখুন (${count})`,
    seeLess: "কম দেখুন",
    searchIn: (name) => `${name} খুঁজুন`,
    noMatches: "কিছু মেলেনি",
    allFilters: "সব ফিল্টার",
    moreFilters: "আরও ফিল্টার",
    clearAll: "সব মুছুন",
    applyFilters: "ফিল্টার প্রয়োগ করুন",
    selected: (count) => `, ${count}টি বাছাই করা`,
    showProducts: (count) => `${count}টি পণ্য দেখুন`,
    showProductsPlain: "পণ্য দেখুন",
    noMatchingProducts: "কোনো পণ্য মেলেনি",
    filterBy: "ফিল্টার করুন",
    appliedFilters: "চালু ফিল্টার",
    remove: (label) => `${label} ফিল্টার সরান`,
  },
  product: {
    increaseQuantity: "পরিমাণ বাড়ান",
    decreaseQuantity: "পরিমাণ কমান",
    purchaseOptions: "কীভাবে কিনবেন",
    oneTimePurchase: "একবার কেনা",
    purchaseOptionNone: "কোনোটি নয়",
    purchaseOptionPrice: "দাম কার্টে দেখানো হবে",
    zoom: "বড় করুন",
    zoomedView: (name) => `${name} — বড় করে দেখা`,
    zoomedImage: "বড় করা পণ্যের ছবি",
    imageZoom: "পণ্যের ছবি বড় করে দেখা",
    closeZoom: "বড় ছবি বন্ধ করুন",
    zoomHint: "বড় করতে দুবার ট্যাপ করুন • সরাতে টানুন",
    media: "পণ্যের ছবি ও ভিডিও",
    scrollMediaUp: "পণ্যের ছবিগুলো ওপরে সরান",
    scrollMediaDown: "পণ্যের ছবিগুলো নিচে সরান",
    viewImage: (position, name) => `${position} নম্বর ছবি দেখুন: ${name}`,
    playVideo: (position, name) => `${position} নম্বর ভিডিও চালান: ${name}`,
    video: "ভিডিও",
    optionValue: (option, value) => `${option}: ${value}`,
    optionSoldOut: (option, value) => `${option}: ${value}। স্টক শেষ।`,
    optionUnavailable: (option, value) => `${option}: ${value}। এই বাছাইয়ের সাথে পাওয়া যাচ্ছে না।`,
    optionSelected: (value) => `${value} বাছাই করা হয়েছে।`,
    combinationUnavailable: "এই অপশনগুলো একসাথে পাওয়া যায় না।",
    purchaseOptionsLimit: (max) => `এই পণ্যটি কেনার এই উপায়গুলোর মধ্যে একসাথে সর্বোচ্চ ${max}টি বেছে নিন।`,
    previousTabs: "আগের ট্যাব",
    moreTabs: "আরও ট্যাব",
    information: "পণ্যের তথ্য",
    brand: "ব্র্যান্ড",
    emi: (monthly) => `কার্ডে পেমেন্টে ইএমআই, মাসে ${monthly} থেকে`,
    compareSimilar: "একই ধরনের পণ্যের সাথে তুলনা করুন",
    compareThese: "এগুলোর সাথে এই পণ্যটি তুলনা করুন",
    storePolicies: "স্টোরের নীতিমালা",
    recentlyViewed: "সম্প্রতি দেখা পণ্য",
    kit: {
      moreOffers: "আরও অফার",
      included: (count) => `যা যা থাকছে (${count}টি পণ্য)`,
      quantity: (count) => `পরিমাণ ${count}`,
      worth: (amount) => `আলাদা কিনলে ${amount}`,
      save: (amount, percent) => `সাশ্রয় ${amount} (${percent}%)`,
      unavailable: (count) => `${count}টি পণ্য এখন পাওয়া যাচ্ছে না`,
      seeAll: (count) => `সব ${count}টি পণ্য দেখুন`,
      chooseOptions: "অপশন বেছে নিন",
      delivery: {
        physical: "ডেলিভারি বা পিকআপ",
        service: "সেবা: ডেলিভারির কিছু নেই",
        digital_key: "পেমেন্টের পর লাইসেন্স কী",
        digital_file: "পেমেন্টের পর ডাউনলোড",
      },
    },
    quickBuy: {
      productUnavailable: "এই পণ্যটি এখন পাওয়া যাচ্ছে না।",
      variantRequired: "কেনার আগে পাওয়া যায় এমন একটি অপশন বেছে নিন।",
      variantNotFound: "ওই অপশনটি আর পাওয়া যাচ্ছে না। অন্য একটি অপশন বেছে নিন।",
      outOfStock: "এই পণ্যটি এখন স্টকে নেই।",
      invalidQuantity: "সঠিক পরিমাণ বেছে নিন।",
      quantityUnavailable: "এই পরিমাণ এখন পাওয়া যাচ্ছে না। পরিমাণ কমিয়ে দিন।",
      priceChanged: "এই পণ্যের দাম বদলেছে। কেনার আগে দেখে নিন।",
      purchaseOptionUnavailable: "এই পণ্যটি ওভাবে আর কেনা যায় না। অন্য একটি উপায় বেছে নিন।",
      purchaseOptionsConflict: "এই উপায়গুলো একসাথে বেছে এই পণ্যটি কেনা যায় না। এগুলোর একটি বেছে নিন।",
      validationUnavailable: "পণ্যটির তথ্য হালনাগাদ করা যায়নি। আবার চেষ্টা করুন।",
      processingFailed: "পণ্যটি প্রস্তুত করা যায়নি। আবার চেষ্টা করুন।",
    },
    sections: "পণ্যের অংশ",
    description: "বিবরণ",
    details: "বিস্তারিত",
    reviews: "রিভিউ",
    keyFeatures: "মূল ফিচার",
    similar: "একই রকম",
    top: "উপরে",
    deliveryFacts: "ডেলিভারি, পেমেন্ট ও রিটার্ন",
  },
  delivery: {
    free: "ফ্রি",
    freeDelivery: "ফ্রি ডেলিভারি",
    freeDetail: "এই পণ্যের ডেলিভারি ফ্রি। অর্ডারের অন্য পণ্যের ডেলিভারি চার্জ আলাদা।",
    calculated: "ডেলিভারি চার্জ চেকআউটে হিসাব হবে",
    calculatedDetail: "চার্জ আপনার ঠিকানা ও অর্ডারের ওপর নির্ভর করে।",
    freeInSomeAreas: "কিছু এলাকায় ফ্রি ডেলিভারি",
    from: (amount) => `ডেলিভারি ${amount} থেকে`,
    dependsOnArea: "চার্জ আপনার এলাকার ওপর নির্ভর করে",
    freeOver: (amount) => `${amount}-এর বেশি অর্ডারে ফ্রি`,
    freeOverLower: (amount) => `${amount}-এর বেশি অর্ডারে ফ্রি`,
    single: (fee) => `ডেলিভারি ${fee}`,
    range: (min, max) => `ডেলিভারি ${min}–${max}`,
    method: (name, fee) => `${name} ${fee}`,
    pickupFrom: (amount) => `${amount} থেকে`,
    pickupPoints: (count) => `${count}টি পিকআপ পয়েন্ট`,
    cashOnDelivery: "ক্যাশ অন ডেলিভারি",
    setupHint: "স্টোর সেটআপ: এই মার্কেটের দেশগুলোর জন্য রেটসহ একটি ডেলিভারি জোন (সেটিংস › শিপিং ও ডেলিভারি) বা একটি পিকআপ লোকেশন যোগ করুন, যাতে কাস্টমাররা অর্ডার করতে পারেন।",
    payOnService: "সেবা শেষে পরিশোধ",
    payAdvance: "অল্প অগ্রিম অনলাইনে দিন, বাকিটা ডেলিভারির সময়।",
    payOnArrival: "অর্ডার হাতে পেয়ে দাম দিন।",
    finalSale: "ফেরতযোগ্য নয়",
    returnsAccepted: "ফেরত নেওয়া হয়",
    dayReturns: (days) => `${days} দিনের মধ্যে ফেরত`,
    noReturns: "ফেরত নেওয়া হয় না।",
    freeReturn: "ফেরত পাঠানো ফ্রি।",
    buyerPaysReturn: "ফেরত পাঠানোর খরচ কাস্টমারের।",
  },
};

export function catalogCopy(language: StorefrontLanguage | string | null | undefined): CatalogCopy {
  return storefrontLanguage(language) === "bn" ? BN : EN;
}

// Every word of the manifest, in each language Noor speaks: what the theme
// editor says to the merchant, and the defaults buyers read until the
// merchant writes their own. To add a language, add its tag to each entry.
// The words of the markup stand beside it, in `t(context, { en, bn })`.

const say = (en: string, bn: string) => ({ en, bn });

/** Labels and choices that many parts share. */
export const COMMON = {
  smallHeading: say("Small heading", "ছোট শিরোনাম"),
  heading: say("Heading", "শিরোনাম"),
  text: say("Text", "লেখা"),
  title: say("Title", "শিরোনাম"),
  name: say("Name", "নাম"),
  image: say("Image", "ছবি"),
  photo: say("Photo", "ছবি"),
  photos: say("Photos", "ছবিগুলো"),
  link: say("Link", "লিংক"),
  linkText: say("Link text", "লিংকের লেখা"),
  buttonText: say("Button text", "বাটনের লেখা"),
  buttonLink: say("Button link", "বাটনের লিংক"),
  product: say("Product", "পণ্য"),
  points: say("Points", "পয়েন্ট"),
  point: say("Point", "পয়েন্ট"),
  item: say("Item", "আইটেম"),
  items: say("Items", "আইটেমগুলো"),
  icon: say("Icon", "আইকন"),
  layout: say("Layout", "সাজ"),
  style: say("Style", "ধরন"),
  height: say("Height", "উচ্চতা"),
  photoSide: say("Photo side", "ছবি কোন পাশে"),
  background: say("Background", "পটভূমি"),
  spacing: say("Space above and below", "ওপরে ও নিচে ফাঁকা জায়গা"),
  align: say("Alignment", "কোন দিকে"),
  phoneForOrders: say("Phone for orders", "অর্ডারের ফোন নম্বর"),
  orderButtonText: say("Order button text", "অর্ডার বাটনের লেখা"),

  left: say("Left", "বাঁয়ে"),
  centre: say("Centre", "মাঝখানে"),
  right: say("Right", "ডানে"),
  small: say("Small", "ছোট"),
  medium: say("Medium", "মাঝারি"),
  large: say("Large", "বড়"),
  fullScreen: say("Full screen", "পুরো স্ক্রিন"),
  page: say("Page", "পেজের রং"),
  soft: say("Soft panel", "হালকা প্যানেল"),
  dark: say("Dark", "গাঢ়"),
  brand: say("Brand colour", "ব্র্যান্ডের রং"),
  grid: say("Grid", "গ্রিড"),
  row: say("Scrolling row", "পাশে সরানো সারি"),
};

export const ICONS = {
  truck: say("Delivery truck", "ডেলিভারি গাড়ি"),
  cash: say("Cash", "নগদ টাকা"),
  returns: say("Returns", "ফেরত"),
  shield: say("Shield", "ঢাল"),
  badge: say("Quality badge", "মানের ব্যাজ"),
  box: say("Box", "বাক্স"),
  chat: say("Chat", "চ্যাট"),
  phone: say("Phone", "ফোন"),
  gift: say("Gift", "উপহার"),
  leaf: say("Leaf", "পাতা"),
  heart: say("Heart", "হৃদয়"),
  clock: say("Clock", "ঘড়ি"),
  star: say("Star", "তারা"),
  sparkle: say("Sparkle", "ঝিলিক"),
  check: say("Check", "টিক চিহ্ন"),
};

/** Help under a field: what an empty field does, or how to fill it. */
export const HELP = {
  productName: say("Empty: the product's name.", "খালি রাখলে: পণ্যের নাম।"),
  productPhotos: say("Empty: the product's photos.", "খালি রাখলে: পণ্যের ছবি।"),
  bestSeller: say("Empty: your best seller, once something is sold.", "খালি রাখলে: কিছু বিক্রি হলে আপনার সবচেয়ে বেশি বিক্রি হওয়া পণ্য।"),
  summary: say("A sentence under the heading, such as where these reviews come from.", "শিরোনামের নিচে একটি বাক্য, যেমন রিভিউগুলো কোথা থেকে নেওয়া।"),
  reviewDetail: say("A city, or what they bought.", "শহর, অথবা কী কিনেছেন।"),
  reviewPhoto: say("The product, a message or an unboxing.", "পণ্য, মেসেজ বা আনবক্সিংয়ের ছবি।"),
  photosFirst: say("Shown before the product's own photos.", "পণ্যের নিজের ছবির আগে দেখা যাবে।"),
  endsAt: say("Your store's time: 2026-12-31 or 2026-12-31 18:00. Empty: no countdown.", "আপনার স্টোরের সময়ে: 2026-12-31 বা 2026-12-31 18:00। খালি রাখলে সময় গোনা হবে না।"),
  urgency: say("Shown with the countdown. Empty: “Offer ends in”.", "সময় গোনার সঙ্গে দেখা যায়। খালি রাখলে: “অফার শেষ হবে”।"),
  callButton: say("Shows a “Call to order” button.", "“কল করে অর্ডার” বাটন দেখায়।"),
  whatsapp: say("With the country code, such as 8801XXXXXXXXX.", "দেশের কোডসহ, যেমন 8801XXXXXXXXX।"),
  iconOrPhoto: say("Stands in the icon's place; large beside the words on photo rows.", "আইকনের জায়গায় বসে; ছবির সারিতে লেখার পাশে বড় করে।"),
  noButton: say("Empty: no button.", "খালি রাখলে বাটন থাকবে না।"),
};

/** Text defaults: buyers read these in the page's language until the merchant writes their own. */
export const DEFAULTS = {
  reviews: say("Customer reviews", "কাস্টমারদের রিভিউ"),
  gallery: say("Gallery", "গ্যালারি"),
  features: say("Why you'll love it", "কেন ভালো লাগবে"),
};

/** One entry per part: its name, its description, and the labels only it has. */
export const PARTS = {
  marquee: {
    name: say("Line of words", "এক লাইন লেখা"),
    description: say("A slim line of short messages; one longer than the screen moves under a finger.", "ছোট ছোট কথার এক সরু লাইন; স্ক্রিনের চেয়ে লম্বা হলে আঙুলে সরে।"),
    words: say("Words", "লেখাগুলো"), solid: say("Dark band", "গাঢ় ফিতা"), plain: say("On the page", "পেজের ওপর"),
  },
  featured: {
    name: say("Featured product", "বাছাই করা পণ্য"),
    description: say("One product in the spotlight: a large photo, the price, a few points and add to cart. Your best seller, until you choose one.", "একটি পণ্য আলাদা করে: বড় ছবি, দাম, কয়েকটি পয়েন্ট আর কার্টে যোগ করার বাটন। আপনি না বাছা পর্যন্ত আপনার সবচেয়ে বেশি বিক্রি হওয়া পণ্য।"),
    meanwhile: say("Until you choose one", "আপনি না বাছা পর্যন্ত"),
  },
  testimonials: {
    name: say("Reviews", "রিভিউ"),
    description: say("What buyers wrote to you: their words, the stars they gave, or photos of messages and unboxings.", "কাস্টমাররা আপনাকে যা লিখেছেন: তাঁদের কথা, দেওয়া তারা, অথবা মেসেজ ও আনবক্সিংয়ের ছবি।"),
    summary: say("Text", "লেখা"), review: say("Review", "রিভিউ"), quote: say("Quote", "মন্তব্য"), detail: say("Detail", "আরও কিছু"), stars: say("Stars", "তারা"),
  },
  video: {
    name: say("Video", "ভিডিও"),
    description: say("A video (an https MP4 link), wide or beside your words.", "একটি ভিডিও (https MP4 লিংক), চওড়া করে বা লেখার পাশে।"),
    url: say("Video link (MP4)", "ভিডিওর লিংক (MP4)"), poster: say("Cover image", "কভার ছবি"), autoplay: say("Play silently on a loop", "শব্দ ছাড়া বারবার চলবে"),
    wide: say("Wide", "চওড়া"), split: say("Beside the words", "লেখার পাশে"),
  },
  gallery: {
    name: say("Photo wall", "ছবির দেয়াল"),
    description: say("Up to twelve square photos, each optionally a link: your Instagram, your customers.", "সর্বোচ্চ বারোটি চৌকো ছবি, চাইলে প্রতিটি একটি লিংক: আপনার ইনস্টাগ্রাম, আপনার কাস্টমাররা।"),
  },
  landingHero: {
    name: say("Landing: product hero", "ল্যান্ডিং: পণ্যের পরিচয়"),
    description: say("The top of a one-product campaign page: photos, the offer price, points, a countdown and “Order now”.", "একটি পণ্যের ক্যাম্পেইন পেজের শুরু: ছবি, অফারের দাম, পয়েন্ট, সময় গোনা আর “এখনই অর্ডার করুন”।"),
    badge: say("Badge", "ব্যাজ"), endsAt: say("Offer ends at", "অফার শেষের সময়"), urgency: say("Words over the countdown", "সময় গোনার ওপরের লেখা"), whatsapp: say("WhatsApp number", "হোয়াটসঅ্যাপ নম্বর"),
  },
  landingFeatures: {
    name: say("Landing: features", "ল্যান্ডিং: সুবিধা"),
    description: say("Why to buy: short points with icons, photo rows or numbered steps, with an “Order now” button.", "কেন কিনবেন: আইকনসহ ছোট পয়েন্ট, ছবির সারি বা ধাপে ধাপে, সঙ্গে “এখনই অর্ডার করুন” বাটন।"),
    points: say("Points with icons", "আইকনসহ পয়েন্ট"), rows: say("Photo rows", "ছবির সারি"), steps: say("Numbered steps", "নম্বর দেওয়া ধাপ"),
  },
  landingOrder: {
    name: say("Landing: order form", "ল্যান্ডিং: অর্ডার ফর্ম"),
    description: say("The product, your assurances and the store's order form; while checkout is not ready, a link to the product's page.", "পণ্য, আপনার আশ্বাস আর স্টোরের অর্ডার ফর্ম; চেকআউট প্রস্তুত না থাকলে পণ্যের পেজের লিংক।"),
    submit: say("Submit button text", "জমা দেওয়ার বাটনের লেখা"), maxQuantity: say("Most of one order", "এক অর্ডারে সর্বোচ্চ কয়টি"),
    assurances: say("Assurances", "আশ্বাস"), assurance: say("Assurance", "আশ্বাস"), stickyBar: say("Order bar at the bottom of phones", "ফোনের নিচে অর্ডারের বার"), barLabel: say("Order bar button text", "অর্ডার বারের বাটনের লেখা"),
  },
  look: {
    name: say("Shop the look, with points", "সাজের পণ্য, পয়েন্টসহ"),
    description: say("A photo with numbered points beside the products in it.", "নম্বর দেওয়া পয়েন্টসহ একটি ছবি, পাশে তার পণ্যগুলো।"),
    across: say("Across (%)", "পাশাপাশি (%)"), down: say("Down (%)", "ওপর থেকে নিচে (%)"),
  },
  story: {
    name: say("Story with numbers", "সংখ্যাসহ গল্প"),
    description: say("An editorial section's photo beside your words with points and numbers, or its heading and paragraphs. Other layouts stay the store's.", "এডিটোরিয়াল সেকশনের ছবি, পাশে আপনার লেখা, পয়েন্ট ও সংখ্যা; অথবা শিরোনাম ও অনুচ্ছেদ। অন্য সাজগুলো স্টোরের মতোই থাকে।"),
    numbers: say("Numbers", "সংখ্যাগুলো"), number: say("Number", "সংখ্যা"), label: say("Label", "নাম"), headingSize: say("Heading size", "শিরোনামের আকার"),
  },
};

/** The template and the campaign page: written into the theme when a merchant starts from them. */
export const STARTS = {
  template: say("Showroom", "শোরুম"),
  sellsHome: say("Furniture, home, light", "আসবাব, ঘর, আলো"),
  sellsJewellery: say("Jewellery, art, handmade", "গয়না, শিল্পকর্ম, হাতে তৈরি জিনিস"),
  templateDescription: say(
    "Every product on its own color, under an arch. The home page fills itself from your shop: its name, categories, new products, best seller, offers and delivery facts. Add a photo, your story and what buyers wrote when you have them.",
    "প্রতিটি পণ্য নিজের রঙের ওপর, খিলানের নিচে। হোমপেজ আপনার দোকান থেকেই নিজে সাজে: নাম, ক্যাটাগরি, নতুন পণ্য, সবচেয়ে বেশি বিক্রি, ছাড় আর ডেলিভারির তথ্য। ছবি, নিজের গল্প আর কাস্টমারদের কথা হাতে এলে যোগ করুন।",
  ),
  newArrivals: say("New arrivals", "নতুন এসেছে"),
  onSale: say("On sale now", "এখন ছাড়ে"),
  byCategory: say("Shop by category", "ক্যাটাগরি ধরে দেখুন"),
  campaign: say("Product campaign", "পণ্যের ক্যাম্পেইন"),
  campaignDescription: say(
    "A page that sells one product: its price, room for your selling points, how to order, and the store's order form.",
    "একটি পণ্য বিক্রির পেজ: দাম, আপনার বলার কথা, কীভাবে অর্ডার করবেন, আর স্টোরের অর্ডার ফর্ম।",
  ),
  howToOrder: say("How to order", "যেভাবে অর্ডার করবেন"),
  stepOptions: say("Choose your options", "পছন্দেরটি বাছুন"),
  stepOptionsText: say("Pick the size or colour and how many you want.", "সাইজ বা রং আর কয়টি নেবেন, বেছে নিন।"),
  stepDetails: say("Fill in the form", "ফর্মটি পূরণ করুন"),
  stepDetailsText: say("Your name, phone number and delivery address.", "আপনার নাম, ফোন নম্বর আর ডেলিভারির ঠিকানা দিন।"),
  stepConfirm: say("Check the total and confirm", "মোট দাম দেখে নিশ্চিত করুন"),
  stepConfirmText: say("You see the full price with delivery before you place the order.", "অর্ডার দেওয়ার আগে ডেলিভারিসহ পুরো দাম দেখতে পাবেন।"),
};

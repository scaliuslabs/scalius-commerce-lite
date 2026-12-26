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
  colours: say("Colours", "রং"),
  spacing: say("Space above and below", "ওপরে ও নিচে ফাঁকা জায়গা"),
  align: say("Alignment", "কোন দিকে"),
  wordsPosition: say("Words position", "লেখার জায়গা"),
  darken: say("Darken the photo", "ছবি গাঢ় করুন"),
  secondsPerSlide: say("Seconds per slide", "প্রতি স্লাইডে সেকেন্ড"),
  phoneForOrders: say("Phone for orders", "অর্ডারের ফোন নম্বর"),
  orderButtonText: say("Order button text", "অর্ডার বাটনের লেখা"),

  left: say("Left", "বাঁয়ে"),
  centre: say("Centre", "মাঝখানে"),
  right: say("Right", "ডানে"),
  none: say("None", "নেই"),
  small: say("Small", "ছোট"),
  medium: say("Medium", "মাঝারি"),
  large: say("Large", "বড়"),
  fullScreen: say("Full screen", "পুরো স্ক্রিন"),
  page: say("Page", "পেজের রং"),
  soft: say("Soft panel", "হালকা প্যানেল"),
  dark: say("Dark", "গাঢ়"),
  brand: say("Brand colour", "ব্র্যান্ডের রং"),
  no: say("No", "না"),
  aLittle: say("A little", "একটু"),
  more: say("More", "বেশি"),
  grid: say("Grid", "গ্রিড"),
  row: say("Scrolling row", "পাশে সরানো সারি"),
  cards: say("Cards", "কার্ড"),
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
  ownListing: say("Empty: the products' own page, when there is a link text.", "খালি রাখলে: লিংকের লেখা থাকলে পণ্যগুলোর নিজের পেজ।"),
  saleListing: say("Empty: the products' own page.", "খালি রাখলে: পণ্যগুলোর নিজের পেজ।"),
  productName: say("Empty: the product's name.", "খালি রাখলে: পণ্যের নাম।"),
  productPhotos: say("Empty: the product's photos.", "খালি রাখলে: পণ্যের ছবি।"),
  shownWithProduct: say("The section shows once you choose one.", "পণ্য বাছলে সেকশনটি দেখা যাবে।"),
  summary: say("Beside the heading, such as “4.9 from 1,200 orders”.", "শিরোনামের পাশে, যেমন “১,২০০ অর্ডারে ৪.৯”।"),
  reviewDetail: say("A city, or what they bought.", "শহর, অথবা কী কিনেছেন।"),
  reviewPhoto: say("The product, a message or an unboxing.", "পণ্য, মেসেজ বা আনবক্সিংয়ের ছবি।"),
  photosFirst: say("Shown before the product's own photos.", "পণ্যের নিজের ছবির আগে দেখা যাবে।"),
  endsAt: say("Your store's time: 2026-12-31 or 2026-12-31 18:00. Empty: no countdown.", "আপনার স্টোরের সময়ে: 2026-12-31 বা 2026-12-31 18:00। খালি রাখলে সময় গোনা হবে না।"),
  urgency: say("Above the countdown, or alone without one.", "সময় গোনার ওপরে; তা না থাকলে একা।"),
  callButton: say("Shows a “Call to order” button.", "“কল করে অর্ডার” বাটন দেখায়।"),
  whatsapp: say("With the country code, such as 8801XXXXXXXXX.", "দেশের কোডসহ, যেমন 8801XXXXXXXXX।"),
  iconOrPhoto: say("Replaces the icon on cards; beside the words on rows.", "কার্ডে আইকনের জায়গায়, সারিতে লেখার পাশে বসে।"),
  noButton: say("Empty: no button.", "খালি রাখলে বাটন থাকবে না।"),
  overHero: say("The header sits on the first photo until the page scrolls.", "পেজ স্ক্রল না করা পর্যন্ত হেডার প্রথম ছবির ওপরে থাকে।"),
  announcements: say("One at a time above the header. Empty: the theme's announcement.", "হেডারের ওপরে একটি একটি করে। খালি রাখলে থিমের ঘোষণা।"),
  splitPosition: say("Beside the photo, Right puts the words on the left.", "ছবির পাশে থাকলে ‘ডানে’ বাছলে লেখা বাঁয়ে বসে।"),
  signupButton: say("Used when the section has no button text of its own.", "সেকশনের নিজের বাটনের লেখা না থাকলে এটি দেখা যাবে।"),
};

/** Text defaults: buyers read these in the page's language until the merchant writes their own. */
export const DEFAULTS = {
  featured: say("Featured product", "বাছাই করা পণ্য"),
  reviewsEyebrow: say("Reviews", "রিভিউ"),
  reviews: say("Customer reviews", "কাস্টমারদের রিভিউ"),
  gallery: say("Gallery", "গ্যালারি"),
  features: say("Why you'll love it", "কেন ভালো লাগবে"),
  stayInTouch: say("Stay in touch", "যোগাযোগে থাকুন"),
  joinList: say("Join the list", "তালিকায় যোগ দিন"),
  look: say("Shop the look", "এই সাজের পণ্য"),
  viewProducts: say("View products", "পণ্য দেখুন"),
  help: say("Help", "সাহায্য"),
};

/** One entry per part: its name, its description, and the labels only it has. */
export const PARTS = {
  slideshow: {
    name: say("Slideshow", "স্লাইডশো"),
    description: say("Full-width slides with words and a button.", "পুরো চওড়া স্লাইড, সঙ্গে লেখা আর বাটন।"),
    slides: say("Slides", "স্লাইডগুলো"), slide: say("Slide", "স্লাইড"),
    phoneImage: say("Image on phones", "ফোনের ছবি"), autoplay: say("Play automatically", "নিজে থেকে চলবে"),
  },
  marquee: {
    name: say("Scrolling words", "চলমান লেখা"),
    description: say("A slim band of words that moves across the page.", "পেজজুড়ে চলতে থাকা লেখার সরু ফিতা।"),
    words: say("Words", "লেখাগুলো"), speed: say("Speed", "গতি"), slow: say("Slow", "ধীর"), normal: say("Normal", "স্বাভাবিক"), fast: say("Fast", "দ্রুত"),
    solid: say("Dark band", "গাঢ় ফিতা"), plain: say("On the page", "পেজের ওপর"), outline: say("Large outlined words", "বড় ফাঁপা অক্ষর"), separator: say("Separator", "মাঝের চিহ্ন"),
  },
  featured: {
    name: DEFAULTS.featured,
    description: say("One product in the spotlight: a large photo, the price, a few points and add to cart.", "একটি পণ্য আলাদা করে: বড় ছবি, দাম, কয়েকটি পয়েন্ট আর কার্টে যোগ করার বাটন।"),
  },
  testimonials: {
    name: say("Reviews", "রিভিউ"),
    description: say("Customer reviews: quotes with stars, or photos of messages and unboxings.", "কাস্টমারদের রিভিউ: তারাসহ মন্তব্য, অথবা মেসেজ ও আনবক্সিংয়ের ছবি।"),
    summary: say("Summary", "সারাংশ"), review: say("Review", "রিভিউ"), quote: say("Quote", "মন্তব্য"), detail: say("Detail", "আরও কিছু"), stars: say("Stars", "তারা"),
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
    badge: say("Badge", "ব্যাজ"), endsAt: say("Offer ends at", "অফার শেষের সময়"), urgency: say("Urgency line", "তাড়ার লেখা"), whatsapp: say("WhatsApp number", "হোয়াটসঅ্যাপ নম্বর"),
  },
  landingFeatures: {
    name: say("Landing: features", "ল্যান্ডিং: সুবিধা"),
    description: say("Why to buy: icon cards, photo rows or numbered steps, with an “Order now” button.", "কেন কিনবেন: আইকনের কার্ড, ছবির সারি বা ধাপে ধাপে, সঙ্গে “এখনই অর্ডার করুন” বাটন।"),
    rows: say("Photo rows", "ছবির সারি"), steps: say("Numbered steps", "নম্বর দেওয়া ধাপ"),
  },
  landingOrder: {
    name: say("Landing: order form", "ল্যান্ডিং: অর্ডার ফর্ম"),
    description: say("The product, your assurances and the store's order form; while checkout is not ready, a link to the product's page.", "পণ্য, আপনার আশ্বাস আর স্টোরের অর্ডার ফর্ম; চেকআউট প্রস্তুত না থাকলে পণ্যের পেজের লিংক।"),
    submit: say("Submit button text", "জমা দেওয়ার বাটনের লেখা"), maxQuantity: say("Most of one order", "এক অর্ডারে সর্বোচ্চ কয়টি"),
    assurances: say("Assurances", "আশ্বাস"), assurance: say("Assurance", "আশ্বাস"), stickyBar: say("Order bar at the bottom of phones", "ফোনের নিচে অর্ডারের বার"), barLabel: say("Order bar button text", "অর্ডার বারের বাটনের লেখা"),
  },
  header: {
    name: say("Noor header", "নূর হেডার"),
    description: say("Announcements, a centred logo with full-width menus, search and a phone drawer; a campaign header on landing pages.", "ঘোষণা, মাঝখানে লোগো, পুরো চওড়া মেনু, সার্চ আর ফোনের মেনু; ল্যান্ডিং পেজে ক্যাম্পেইনের হেডার।"),
    logo: say("Logo", "লোগো"), logoCentre: say("In the middle", "মাঝখানে"), logoFirst: say("First", "শুরুতে"),
    menus: say("Menus", "মেনু"), mega: say("Full-width panels", "পুরো চওড়া প্যানেল"), simple: say("Dropdowns", "ড্রপডাউন"),
    sticky: say("Stay on screen while scrolling", "স্ক্রল করলেও দেখা যাবে"), overHero: say("Over the first section on the homepage", "হোমপেজে প্রথম সেকশনের ওপরে"),
    search: say("Search", "সার্চ"), account: say("Account", "অ্যাকাউন্ট"), announcements: say("Announcements", "ঘোষণাগুলো"), announcement: say("Announcement", "ঘোষণা"),
    onLanding: say("On landing pages", "ল্যান্ডিং পেজে"), campaign: say("Logo and an order button", "লোগো আর অর্ডারের বাটন"), full: say("The full header", "পুরো হেডার"), landingLabel: say("Landing order button text", "ল্যান্ডিংয়ের অর্ডার বাটনের লেখা"),
  },
  footer: {
    name: say("Noor footer", "নূর ফুটার"),
    description: say("A sign-up band, your contact details and menus, and the payment methods you take.", "সাইন আপের ফিতা, আপনার যোগাযোগের তথ্য ও মেনু, আর যেসব মাধ্যমে টাকা নেন।"),
    signupHeading: say("Sign-up heading", "সাইন আপের শিরোনাম"), signupText: say("Sign-up text", "সাইন আপের লেখা"), signupButton: say("Sign-up button", "সাইন আপ বাটন"), tagline: say("Tagline", "এক লাইনের পরিচয়"),
    payments: say("Payment methods", "পেমেন্টের মাধ্যম"), payment: say("Method", "মাধ্যম"),
    campaign: say("Only the legal line", "শুধু আইনি লাইন"), full: say("The full footer", "পুরো ফুটার"),
  },
  card: {
    name: say("Noor card", "নূর কার্ড"),
    description: say("One frame for every photo, the name, the price and the colours, and one quiet button to add to the cart.", "সব ছবির জন্য একই ফ্রেম, নাম, দাম আর রং, সঙ্গে কার্টে যোগ করার একটি শান্ত বাটন।"),
    action: say("Add to cart", "কার্টে যোগ"), round: say("A round button on the photo", "ছবির ওপরে গোল বাটন"), button: say("A button under the price", "দামের নিচে বাটন"),
    rating: say("Show rating", "রেটিং দেখান"), hover: say("Second photo on hover", "মাউস রাখলে দ্বিতীয় ছবি"), colours: say("Show colours", "রং দেখান"),
  },
  product: {
    name: say("Noor product page", "নূর পণ্যের পেজ"),
    description: say("Large photos, and beside them one column that stays in view: the name, the price, the options and the buttons, then the description and details folded.", "বড় ছবি, আর পাশে একটি কলাম যা সব সময় চোখের সামনে থাকে: নাম, দাম, অপশন ও বাটন, তারপর ভাঁজ করা বিবরণ ও বিস্তারিত।"),
    breadcrumbs: say("Breadcrumbs", "পেজের পথ"), details: say("Description", "বিবরণ"), reviews: say("Reviews", "রিভিউ"), related: say("Related products", "কাছাকাছি পণ্য"),
    sizeLink: say("Size help page", "সাইজ সহায়তার পেজ"), sizeHelp: say("Shown on products that come in sizes.", "যেসব পণ্যের সাইজ আছে, সেগুলোতে দেখা যায়।"),
    questions: say("Questions on every product page", "প্রতিটি পণ্যের পেজে প্রশ্ন"), question: say("Question", "প্রশ্ন"), answer: say("Answer", "উত্তর"),
  },
  hero: {
    name: say("Noor hero", "নূর হিরো"),
    description: say("The first slide as a large photo with words over it or beside it; several slides become a slideshow.", "প্রথম স্লাইড বড় ছবি হয়ে, লেখা ওপরে বা পাশে; কয়েকটি স্লাইড থাকলে স্লাইডশো।"),
    secondLabel: say("Second button text", "দ্বিতীয় বাটনের লেখা"), secondLink: say("Second button link", "দ্বিতীয় বাটনের লিংক"),
    overlay: say("Words over the photo", "ছবির ওপরে লেখা"), split: say("Words beside the photo", "ছবির পাশে লেখা"), autoplay: say("Play slides automatically", "স্লাইড নিজে থেকে চলবে"),
  },
  products: {
    tabs: say("Noor product tabs", "নূর পণ্যের ট্যাব"), tabsDescription: say("Products in tabs, as a grid or a scrolling row.", "ট্যাবে সাজানো পণ্য, গ্রিড বা পাশে সরানো সারিতে।"),
    grid: say("Noor product grid", "নূর পণ্যের গ্রিড"), gridDescription: say("Products in a grid of the section's columns and rows.", "সেকশনের কলাম ও সারি অনুযায়ী পণ্যের গ্রিড।"),
    rail: say("Noor product row", "নূর পণ্যের সারি"), railDescription: say("Products in a scrolling row.", "পাশে সরানো সারিতে পণ্য।"),
    columns: say("Columns on computers", "কম্পিউটারে কলাম"),
  },
  tiles: {
    categories: say("Noor category tiles", "নূর ক্যাটাগরি টাইল"), categoriesDescription: say("The chosen categories as tiles: a mosaic, a row or circles.", "বাছাই করা ক্যাটাগরি টাইল হয়ে: মোজাইক, সারি বা গোল।"),
    cards: say("Noor photo tiles", "নূর ছবির টাইল"), cardsDescription: say("Photo cards with a label and a link as tiles: a mosaic, a row or circles.", "নাম ও লিংকসহ ছবির কার্ড টাইল হয়ে: মোজাইক, সারি বা গোল।"),
    promos: say("Noor promo tiles", "নূর প্রমো টাইল"), promosDescription: say("Up to three large photo links side by side; each photo's description is its heading.", "পাশাপাশি সর্বোচ্চ তিনটি বড় ছবির লিংক; ছবির বিবরণই তার শিরোনাম।"),
    mosaic: say("Mosaic", "মোজাইক"), row: say("Row of tall tiles", "লম্বা টাইলের সারি"), circles: say("Circles", "গোল"),
  },
  look: {
    name: say("Noor shop the look", "নূর সাজের পণ্য"),
    description: say("A photo with numbered points beside the products in it.", "নম্বর দেওয়া পয়েন্টসহ একটি ছবি, পাশে তার পণ্যগুলো।"),
    across: say("Across (%)", "পাশাপাশি (%)"), down: say("Down (%)", "ওপর থেকে নিচে (%)"),
  },
  sale: {
    name: say("Noor sale banner", "নূর অফার ব্যানার"),
    description: say("A banner counting down to the promotion's end, then its products in a row.", "অফার শেষ হওয়ার সময় গোনা ব্যানার, তারপর সারিতে তার পণ্য।"),
  },
  promises: {
    name: say("Noor promises", "নূর প্রতিশ্রুতি"),
    description: say("The store's delivery facts or your own points with icons.", "স্টোরের ডেলিভারির তথ্য বা আপনার নিজের পয়েন্ট, আইকনসহ।"),
    strip: say("A row", "এক সারিতে"), centred: say("Centred", "মাঝখানে"),
  },
  story: {
    name: say("Noor story and text", "নূর গল্প ও লেখা"),
    description: say("An editorial section's photo beside your words with points and numbers, or its heading and paragraphs. Other layouts stay the store's.", "এডিটোরিয়াল সেকশনের ছবি, পাশে আপনার লেখা, পয়েন্ট ও সংখ্যা; অথবা শিরোনাম ও অনুচ্ছেদ। অন্য সাজগুলো স্টোরের মতোই থাকে।"),
    numbers: say("Numbers", "সংখ্যাগুলো"), number: say("Number", "সংখ্যা"), label: say("Label", "নাম"), headingSize: say("Heading size", "শিরোনামের আকার"),
  },
  textBlock: {
    name: say("Noor text", "নূর লেখা"),
    description: say("Long text as a heading and paragraphs, with an optional button.", "শিরোনাম ও অনুচ্ছেদে লম্বা লেখা, চাইলে একটি বাটন।"),
  },
  specifications: {
    name: say("Noor specifications", "নূর স্পেসিফিকেশন"),
    description: say("The product's specifications, including values connected to its custom fields.", "পণ্যের স্পেসিফিকেশন, কাস্টম ফিল্ডের মানসহ।"),
  },
  faq: {
    name: say("Noor questions", "নূর প্রশ্নোত্তর"),
    description: say("Questions that open to their answers, marked up for search engines.", "প্রশ্নে চাপ দিলে উত্তর খোলে, সার্চ ইঞ্জিনের জন্য সাজানো।"),
    contactLabel: say("Contact button text", "যোগাযোগ বাটনের লেখা"), contactLink: say("Contact button link", "যোগাযোগ বাটনের লিংক"), structured: say("Show in search results (FAQ markup)", "সার্চ রেজাল্টে দেখান (FAQ মার্কআপ)"),
  },
  signup: {
    name: say("Noor sign-up call", "নূর সাইন আপ"),
    description: say("Invites buyers to join your list; the button opens the store's sign-up page.", "কাস্টমারদের তালিকায় যোগ দিতে ডাকে; বাটনে স্টোরের সাইন আপ পেজ খোলে।"),
  },
};

/** The template and the campaign page: written into the theme when a merchant starts from them. */
export const STARTS = {
  template: say("Noor", "নূর"),
  templateDescription: say(
    "An editorial store: product rows from the start, then a hero, category tiles and a featured product as soon as you add a slide photo, pick categories and choose the product. Add your own story, reviews and policies from the section library.",
    "সম্পাদকীয় সাজের স্টোর: শুরু থেকেই পণ্যের সারি; স্লাইডের ছবি দিলে, ক্যাটাগরি আর পণ্য বাছলে হিরো, ক্যাটাগরির টাইল ও বাছাই করা পণ্য। নিজের গল্প, রিভিউ ও নীতিমালা সেকশন লাইব্রেরি থেকে যোগ করুন।",
  ),
  newArrivals: say("New arrivals", "নতুন এসেছে"),
  newIn: say("New in", "নতুন"),
  onSale: say("On sale", "ছাড়ে"),
  byCategory: say("Shop by category", "ক্যাটাগরি ধরে কিনুন"),
  popular: say("Popular products", "জনপ্রিয় পণ্য"),
  shopAll: say("Shop all", "সব দেখুন"),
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

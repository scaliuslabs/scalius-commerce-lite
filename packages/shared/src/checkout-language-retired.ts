// Every wording that once was the standard of a checkout word and is not any more, in either language: collected from
// the presets' whole history and from the first dashboard's form, by script. A saved word that equals one of them was
// saved, not chosen (`resolveCheckoutLanguageData`). Changing a standard word? Its old wording goes here
// (checkout-language.test.ts compares with the last release).
import type { CheckoutLanguageKey } from "./checkout-language-presets";

export const RETIRED_CHECKOUT_LANGUAGE_DEFAULTS: Partial<Record<CheckoutLanguageKey, readonly string[]>> = {
  checkoutSectionTitle: [
    "Checkout Information",
  ],
  cartSectionTitle: [
    "Shopping Cart",
  ],
  customerNameLabel: [
    "Full Name",
  ],
  customerPhoneLabel: [
    "Phone Number",
  ],
  customerPhonePlaceholder: [
    "Phone number",
    "ফোন নম্বর",
    "01XXXXXXXXX",
  ],
  customerPhoneHelp: [
    "11-digit mobile number starting with 01. The courier calls this number.",
    "Enter your phone number with country code",
    "০১ দিয়ে শুরু ১১ সংখ্যার মোবাইল নম্বর। কুরিয়ার এই নম্বরে কল করবে।",
    "কান্ট্রি কোডসহ আপনার ফোন নম্বর লিখুন",
    "Example: 01712345678",
  ],
  customerPhonePickupHelp: [
    "11-digit mobile number starting with 01. We call this number when your order is ready to pick up.",
    "০১ দিয়ে শুরু ১১ সংখ্যার মোবাইল নম্বর। অর্ডার নেওয়ার জন্য তৈরি হলে আমরা এই নম্বরে কল করব।",
  ],
  customerPhoneServiceHelp: [
    "11-digit mobile number starting with 01. We send your order updates to this number.",
    "০১ দিয়ে শুরু ১১ সংখ্যার মোবাইল নম্বর। অর্ডারের আপডেট এই নম্বরে পাঠানো হবে।",
  ],
  customerEmailLabel: [
    "Email (Optional)",
  ],
  shippingAddressLabel: [
    "Delivery Address",
  ],
  shippingAddressPlaceholder: [
    "Enter your full delivery address",
    "আপনার সম্পূর্ণ ডেলিভারির ঠিকানা লিখুন",
  ],
  zoneLabel: [
    "Zone",
    "এলাকা",
  ],
  areaLabel: [
    "Area (Optional)",
  ],
  billingSameAsShippingText: [
    "Same as shipping address",
    "শিপিং ঠিকানার মতোই",
  ],
  shippingMethodLabel: [
    "Choose Delivery Option",
  ],
  orderNotesLabel: [
    "Order Notes (Optional)",
  ],
  orderNotesPlaceholder: [
    "Any special instructions for your order?",
    "অর্ডার সম্পর্কে বিশেষ কোনো নির্দেশনা আছে?",
  ],
  continueShoppingText: [
    "Continue Shopping",
  ],
  shippingText: [
    "Shipping",
    "ডেলিভারি চার্জ",
  ],
  placeOrderText: [
    "Place Order",
  ],
  processingText: [
    "Processing...",
  ],
  orderReceiptExpiredMessageText: [
    "This private receipt is no longer available in this browser. Sign in to check account orders, or contact the store if you still need help.",
    "এই ব্রাউজারে ব্যক্তিগত রসিদটি আর পাওয়া যাচ্ছে না। অ্যাকাউন্টের অর্ডার দেখতে সাইন ইন করুন অথবা সাহায্যের জন্য দোকানের সঙ্গে যোগাযোগ করুন।",
  ],
  orderReceiptPaymentIssueMessageText: [
    "Order #{orderId} is saved. Retry payment below instead of placing another order.",
    "অর্ডার #{orderId} সংরক্ষিত আছে। নতুন অর্ডার না করে নিচে থেকে আবার পেমেন্ট করুন।",
  ],
  orderReceiptPaymentPendingTitleText: [
    "Confirming payment",
    "পেমেন্ট নিশ্চিত করা হচ্ছে",
  ],
  orderReceiptPaymentPendingMessageText: [
    "Order #{orderId} is saved. Do not place it again while we check the payment.",
    "অর্ডার #{orderId} সংরক্ষিত আছে। পেমেন্ট যাচাই করার সময় অর্ডারটি আবার দেবেন না।",
  ],
  orderReceiptRequestRejectedText: [
    "The store could not accept this request. Contact the store if you still need help.",
    "দোকান অনুরোধটি গ্রহণ করতে পারেনি। আরও সাহায্য লাগলে দোকানের সঙ্গে যোগাযোগ করুন।",
  ],
  orderReceiptRequestSettledText: [
    "This request is settled. Contact the store if you still need help.",
    "অনুরোধটি নিষ্পত্তি হয়েছে। আরও সাহায্য লাগলে দোকানের সঙ্গে যোগাযোগ করুন।",
  ],
  orderReceiptCancelText: [
    "Cancel",
    "বাতিল করুন",
  ],
  orderReceiptTrackOrderHelpText: [
    "You can track your order on any device with its order number.",
    "You can open your order on any device with its order number and the phone number you used.",
    "অর্ডার নম্বর দিয়ে যেকোনো ডিভাইস থেকে আপনার অর্ডার ট্র্যাক করতে পারবেন।",
    "অর্ডার নম্বর ও অর্ডারে দেওয়া ফোন নম্বর দিয়ে যেকোনো ডিভাইস থেকে আপনার অর্ডারটি দেখতে পারবেন।",
  ],
  trackOrderIntroText: [
    "Enter your order number to see where your order is.",
    "Enter your order number and the phone number used for the order.",
    "আপনার অর্ডার কোথায় আছে দেখতে অর্ডার নম্বর লিখুন।",
    "আপনার অর্ডার নম্বর এবং অর্ডারে দেওয়া ফোন নম্বরটি লিখুন।",
  ],
  trackOrderCodeSentText: [
    "If these details match an order, we've sent a code to the phone number or email saved on it.",
    "তথ্যগুলো কোনো অর্ডারের সাথে মিললে, সেই অর্ডারে সংরক্ষিত ফোন নম্বর বা ইমেইলে একটি কোড পাঠানো হয়েছে।",
  ],
  trackOrderNotFoundText: [
    "We couldn't find an order with that number. Check it and try again.",
    "এই নম্বরে কোনো অর্ডার পাওয়া যায়নি। নম্বরটি দেখে আবার চেষ্টা করুন।",
  ],
  trackOrderUnavailableText: [
    "Order tracking isn't available right now. Contact the store.",
    "এই মুহূর্তে অর্ডার ট্র্যাক করা যাচ্ছে না। দোকানের সাথে যোগাযোগ করুন।",
  ],
  termsText: [
    "By placing this order, you agree to our Terms of Service and Privacy Policy.",
    "অর্ডারটি নিশ্চিত করলে আপনি আমাদের পরিষেবার শর্তাবলি ও গোপনীয়তা নীতিতে সম্মত হচ্ছেন।",
    "By placing this order, you agree to our Terms of Service and Privacy Policy",
  ],
  processingOrderTitle: [
    "Processing Your Order",
  ],
  unavailableText: [
    "Unavailable",
    "পাওয়া যাচ্ছে না",
  ],
  taxVerificationFailedText: [
    "We could not verify tax. Change the destination or try again.",
    "কর যাচাই করা যায়নি। গন্তব্য পরিবর্তন করুন অথবা আবার চেষ্টা করুন।",
  ],
  cartAvailabilityFailedText: [
    "Could not verify cart availability. Refresh and try again.",
    "কার্টের পণ্য যাচাই করা যায়নি। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।",
  ],
  signInPromptText: [
    "Already have an account? Sign in for faster checkout",
    "আগে থেকেই অ্যাকাউন্ট আছে? দ্রুত চেকআউট করতে সাইন ইন করুন",
  ],
  noScriptText: [
    "JavaScript is required to update your cart before checkout.",
    "চেকআউটের আগে কার্ট হালনাগাদ করতে JavaScript প্রয়োজন।",
  ],
  selectZonePlaceholder: [
    "Select a zone",
    "এলাকা বেছে নিন",
  ],
  zonesLoadFailedText: [
    "Could not load zones. Try again",
    "এলাকাগুলো লোড করা যায়নি। আবার চেষ্টা করুন",
  ],
  noShippingMethodsText: [
    "No shipping methods are available at this time.",
  ],
  phoneInvalidText: [
    "Enter an 11-digit mobile number starting with 01.",
    "Enter a valid phone number.",
    "০১ দিয়ে শুরু ১১ সংখ্যার মোবাইল নম্বর লিখুন।",
    "সঠিক ফোন নম্বর লিখুন।",
  ],
  cityZoneRequiredText: [
    "Choose a city and zone to continue.",
    "এগিয়ে যেতে শহর ও এলাকা বেছে নিন।",
  ],
  zoneRequiredText: [
    "Choose a zone to continue.",
    "এগিয়ে যেতে একটি এলাকা বেছে নিন।",
  ],
  cartOnlinePaymentRequiredText: [
    "{items} can only be paid for online, and this store doesn't take online payments yet. This order can't be placed.",
    "{items} can't be paid for in cash here. Pay with a gift card.",
    "{items}-এর দাম শুধু অনলাইনে দেওয়া যায়, কিন্তু এই স্টোর এখনো অনলাইন পেমেন্ট নেয় না। তাই এই অর্ডারটি দেওয়া যাচ্ছে না।",
    "{items}-এর দাম এখানে ক্যাশে দেওয়া যায় না। গিফট কার্ড দিয়ে দাম দিন।",
  ],
  cartPayLaterSignInText: [
    "{items} can't be paid for in cash here. Pay with a gift card, or sign in to pay with {method}.",
    "{items}-এর দাম এখানে ক্যাশে দেওয়া যায় না। গিফট কার্ড দিয়ে দাম দিন, অথবা {method} দিয়ে দাম দিতে সাইন ইন করুন।",
  ],
  cartPayLaterNotOpenText: [
    "{items} can't be paid for in cash here, and {method} isn't open to your account. Pay with a gift card.",
    "{items}-এর দাম এখানে ক্যাশে দেওয়া যায় না, আর {method} আপনার অ্যাকাউন্টে চালু নেই। গিফট কার্ড দিয়ে দাম দিন।",
  ],
  noPaymentMethodsText: [
    "Only a gift card can pay for this order here: enter one above, or return to your cart to change the order.",
    "No available payment method can accept this order total. Return to your cart or contact the store.",
    "এখানে এই অর্ডারের দাম শুধু গিফট কার্ড দিয়ে দেওয়া যায়: ওপরে একটি দিন, অথবা অর্ডার বদলাতে কার্টে ফিরুন।",
    "এই অর্ডারের মোট টাকার জন্য কোনো পেমেন্ট পদ্ধতি পাওয়া যাচ্ছে না। কার্টে ফিরুন অথবা দোকানের সঙ্গে যোগাযোগ করুন।",
  ],
  keepsPaymentMethodText: [
    "{method} is saved for “{option}”. The store may charge it again without asking you. Remove it in your account any time.",
    "“{option}”-এর জন্য {method} সংরক্ষণ করা হবে। স্টোর আবার জিজ্ঞেস না করেই টাকা নিতে পারবে। অ্যাকাউন্ট থেকে সরানো যাবে।",
  ],
  invoicePaymentDescriptionText: [
    "Net {days}: pay by {date}",
  ],
  invoiceDueText: [
    "Payment due by {date} (net {days})",
  ],
  enterDiscountCodeText: [
    "Enter a discount code",
    "একটি ডিসকাউন্ট কোড লিখুন",
  ],
  discountAppliedText: [
    "Discount applied successfully!",
    "ডিসকাউন্ট সফলভাবে প্রয়োগ হয়েছে!",
  ],
  invalidDiscountCodeText: [
    "Invalid discount code",
    "ডিসকাউন্ট কোডটি সঠিক নয়",
  ],
  discountMinimumQuantityText: [
    "Add {count} more to use {code}.",
  ],
  discountAlreadyUsedText: [
    "This code is already on an order with this phone number. If that order's payment didn't go through, pay for that order or try again in a few hours.",
    "You have already used {code}.",
    "এই ফোন নম্বরের একটি অর্ডারে কোডটি আগেই ব্যবহার হয়েছে। সেই অর্ডারের পেমেন্ট না হয়ে থাকলে অর্ডারটির পেমেন্ট করুন, অথবা কয়েক ঘণ্টা পর আবার চেষ্টা করুন।",
    "আপনি {code} আগেই ব্যবহার করেছেন।",
  ],
  discountOncePerCustomerText: [
    "একজন ক্রেতা {code} একবার ব্যবহার করতে পারবেন।",
  ],
  discountTimesPerCustomerText: [
    "একজন ক্রেতা {code} {count} বার ব্যবহার করতে পারবেন।",
  ],
  shipToReviewText: [
    "Ship to",
  ],
  deliveryOptionReplacedText: [
    "{old} is no longer available for this address, so {new} is selected. Check your total, then place your order.",
    "{old} এই ঠিকানায় আর পাওয়া যাচ্ছে না, তাই {new} বেছে নেওয়া হয়েছে। মোট টাকা দেখে অর্ডার করুন।",
  ],
  deliveryOptionReplacedSameFeeText: [
    "{old} is no longer available for this address, so {new} ({fee}) is selected. Check your total, then place your order.",
    "{old} এই ঠিকানায় আর পাওয়া যাচ্ছে না, তাই {new} ({fee}) বেছে নেওয়া হয়েছে। মোট টাকা দেখে অর্ডার করুন।",
  ],
  deliveryOptionGoneText: [
    "{old} is no longer available for this address. Choose another delivery option.",
    "{old} এই ঠিকানায় আর পাওয়া যাচ্ছে না। অন্য একটি ডেলিভারি অপশন বেছে নিন।",
  ],
  chooseAddressForDeliveryText: [
    "Choose your city and zone to see delivery options.",
    "ডেলিভারি অপশন দেখতে শহর ও জোন বেছে নিন।",
  ],
  addToCartText: [
    "Add to Cart",
  ],
  buyNowText: [
    "Buy Now",
  ],
  editLineText: [
    "সম্পাদনা",
  ],
  editLineLabelText: [
    "{item} সম্পাদনা করুন",
  ],
  onlinePaymentRequiredText: [
    "This item can only be paid for online, and this store doesn't take online payments yet.",
    "This item can't be paid for in cash here. Pay with a gift card at checkout.",
    "এই পণ্যের দাম শুধু অনলাইনে দেওয়া যায়, কিন্তু এই স্টোর এখনো অনলাইন পেমেন্ট নেয় না।",
    "এই পণ্যের দাম এখানে ক্যাশে দেওয়া যায় না। চেকআউটে গিফট কার্ড দিয়ে দাম দিন।",
  ],
  cartLineDigitalText: [
    "Digital item, no shipping",
    "ডিজিটাল পণ্য, শিপিং লাগবে না",
  ],
  cartLineServiceText: [
    "Service, no shipping",
    "সেবা, শিপিং লাগবে না",
  ],
  cartLineShipsFreeText: [
    "Ships free",
  ],
  reviewsTitleText: [
    "ক্রেতাদের রিভিউ",
  ],
  reviewsSortRecentText: [
    "Most recent",
  ],
  reviewsVerifiedText: [
    "Verified purchase",
    "যাচাইকৃত ক্রয়",
  ],
  reviewsVerifiedOnlyText: [
    "শুধু যাচাইকৃত ক্রেতারা এই পণ্যের রিভিউ দিতে পারেন।",
  ],
  reviewsVisibleSoonText: [
    "অন্য ক্রেতারা প্রায় ১৫ মিনিটের মধ্যে পরিবর্তন দেখতে পাবেন।",
  ],
  reviewWithdrawHelpText: [
    "This takes your review off the product page. You can't undo it.",
    "এতে পণ্যের পাতা থেকে আপনার রিভিউ সরে যাবে। এটি আর ফেরানো যাবে না।",
  ],
  reviewRateLimitedText: [
    "Too many tries. Wait a minute, then try again.",
    "অনেকবার চেষ্টা করা হয়েছে। এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।",
  ],
  giftCardRateLimitedText: [
    "Too many tries. Wait a minute, then try again.",
    "অনেকবার চেষ্টা করা হয়েছে। এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।",
  ],
  giftCardCheckoutStepText: [
    "Have a gift card? Pay with it on the next step",
    "Have a gift card? Use it on the payment step",
    "গিফট কার্ড আছে? পেমেন্ট ধাপে ব্যবহার করুন",
  ],
  warrantyClaimRateLimitedText: [
    "Too many tries. Wait a minute, then try again.",
    "অনেকবার চেষ্টা করা হয়েছে। এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।",
  ],
  chooseOptionText: [
    "Choose a {option}",
    "{option} বেছে নিন",
  ],
  customizationRequiredText: [
    "Fill in {field}.",
    "{field} লিখুন।",
  ],
  customizationRequiredChoiceText: [
    "Choose {field}.",
    "{field} বেছে নিন।",
  ],
  customizationRequiredCheckText: [
    "Tick {field} to continue.",
    "এগিয়ে যেতে {field} টিক দিন।",
  ],
};

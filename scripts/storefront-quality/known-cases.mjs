// What each design rule must report, and what it must leave alone: small
// pages, a bad one and a good one as near to it as a designer would let be.
// `pnpm quality:storefront --known-cases` draws them and fails when a rule
// misses its bad page or reports a good one. A new rule starts here, and a
// false alarm on a real page becomes a good page here.
import { CLS_INIT } from "../quality-shared/page-checks.mjs";
import { DESIGN_RULES, measureDesign, measureFocus, measureMoments, measureScrollJump, pageFingerprint } from "./design-rules.mjs";
import { photoFindings, studioPhoto } from "./photo-truth.mjs";
import { framesInPage, pictureFrameFindings } from "./picture-frames.mjs";
import { contrastFindings } from "./pixel-rules.mjs";
import { browserOptions } from "./gallery.mjs";
import { usePressCases } from "./press-cases.mjs";
import { PRESS_RULES } from "./press-page.mjs";

const BASE = `<style>
:root{--primary:#17493a;--theme-text-banner:48px;--theme-text-page:28px;--theme-text-product:26px;--theme-text-section:24px;--theme-text-price:22px;--theme-text-group:16px;--theme-text-body:16px;--theme-text-small:14px;--theme-text-badge:12px}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 "Liberation Sans",Arial,sans-serif;color:#18201c;background:#fff}main{padding:16px}h1,h2,p{margin:0}h2{font-size:24px;line-height:1.2}
.btn{display:inline-flex;align-items:center;justify-content:center;height:48px;min-width:96px;padding:0 16px;border:1px solid #7f8a83;border-radius:6px;background:#fff;color:inherit;font:600 16px Arial}
.main{background:var(--primary);border-color:var(--primary);color:#fff}.row{display:flex;gap:8px;align-items:center}.stack>*+*{margin-top:16px}
.dot{display:inline-block;width:24px;height:24px;border-radius:50%}input[type=text]{height:48px;border:1px solid #7f8a83;border-radius:6px;padding:0 12px;font:inherit}
</style><main class="stack">`;
const page = (body) => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">${BASE}${body}</main></html>`;
const colours = (width) => `<fieldset style="border:0;padding:0;margin:0;display:flex;gap:8px;flex-wrap:wrap">${["Bottle green", "Deep maroon", "Mustard"].map((name) => `<label style="display:inline-flex;gap:8px;align-items:center;height:44px;${width}"><input type="radio" name="c" style="position:absolute;opacity:0"><span class="dot" style="background:#1f5f4a"></span><span style="white-space:nowrap">${name}</span></label>`).join("")}</fieldset>`;
const words = "Woven on a pit loom over three weeks by families in Narayanganj, each piece is a little different from the next one.";

/** A clear header that stays over the page, and a row of names that slid under its logo (the owner's picture, 31 December 2026). */
const HEADER = (ground, slid) => ({ width: 1440, html: page(`<div style="position:sticky;top:0;z-index:5;height:80px;margin-bottom:-${slid}px;display:grid;place-items:center;${ground}font-size:28px;line-height:1.2">Scalius Local</div><nav style="height:44px;display:flex;gap:32px;align-items:center;justify-content:center;background:#e9efec">${["All Footwear", "Bags & Carry", "Desk & Mobile Tech", "Dressed", "Home"].map((name) => `<a href="#">${name}</a>`).join("")}</nav><p>${words}</p>`) });
/** A product's page: photos in a grid of two at the left, the buying part at the right. */
const GRID = (photos) => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">${BASE.replace("padding:16px", "padding:0")}<div style="display:grid;grid-template-columns:2fr 1fr;gap:32px"><div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;align-content:start">${photos}</div><div><h1 style="font-size:28px;line-height:1.2">Merino scarf</h1>${`<p>${words}</p>`.repeat(6)}</div></div></main></html>`;
/** A banner of a fixed shape with a title and its button (the reviewer's picture, 31 December 2026: the button was cut off on phones). */
const TRIO = (high) => page(`<a href="#" style="display:block;height:${high}px;overflow:hidden;background:#e8edf3;padding:16px"><h2>Set the table</h2><p>Stoneware, fired twice.</p><span style="display:inline-flex;align-items:center;height:40px;margin-top:16px;padding:0 20px;border-radius:6px;background:#111;color:#fff">See the set</span></a>`);
/** A thing on white with words beside it, or over it. */
const THING = (over) => page(`<div data-pale style="position:relative;width:340px;height:260px;background:#e8edf3"><img alt="" src="${STUDIO}" style="position:absolute;inset:0;width:100%;height:${over ? 100 : 65}%;object-fit:contain;mix-blend-mode:darken"><h2 style="position:absolute;left:0;right:0;bottom:${over ? 90 : 12}px;text-align:center">Set the table for eight</h2></div>`);
/** Two cards of a shape, the first one with more words than it has room for. */
const TWO = (style) => page(`<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px">${["Ember pour-over kettle, one litre, matt black", "Bowl"].map((name) => `<a href="#" style="${style}align-self:stretch;aspect-ratio:5/4;overflow:clip;display:block;background:#dde;padding-top:80px">${name}<br>${name.length > 9 ? "Fired twice<br>In two glazes" : ""}</a>`).join("")}</div>`);
/** Two names side by side under their photos. */
const NAMES = (gap) => page(`<nav style="display:flex;gap:${gap}px">${["All Footwear", "Bags &amp; Carry"].map((name) => `<a href="#" style="flex:none;color:inherit;text-decoration:none;text-align:center"><span style="display:block;width:64px;height:64px;margin:auto;border-radius:50%;background:#dde"></span>${name}</a>`).join("")}</nav>`);
/** Goods without boxes, two rows of them. */
const SHELF = (gap) => page(`<div class="product-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:${gap}px 12px">${["Saree", "Shawl", "Scarf", "Panjabi"].map((name) => `<article class="product-card"><div style="height:150px;background:#dde"></div><p style="margin-top:8px">${name}</p><button class="btn" style="width:100%;margin-top:12px">Choose options</button></article>`).join("")}</div>`);
/** A picture (1:2) in its frame, as a section of the shop marks it. */
const PICTURED = (frame, fit) => page(`<section data-section-id="s"><div data-picture="mediaId" style="width:320px;${frame};background:#dde"><img alt="" src="/media/product-1.svg" style="display:block;width:100%;height:100%;object-fit:${fit}"></div></section>`);
/** A thing on white cut in a banner; `data-filled`: because the merchant asked for it. */
const FILLED = (asked) => page(`<div data-banner><div data-pale${asked}><img alt="" src="/media/product-1.svg" style="display:block;width:320px;height:320px;object-fit:cover"></div></div>`);
/** The end of a page over a dark footer. */
const FOOT = (room) => `${page(`<div style="padding-bottom:${room}px;margin-bottom:-16px"><div style="height:120px;background:#dde"></div><p>Arc Desk Lamp</p></div>`).replace("</main></html>", "")}</main><footer style="padding:32px 16px;background:#101b35;color:#fff">Shop by category</footer></html>`;
const PHOTO = (more = "") => `<div style="height:820px;background:#7a8c84;${more}"></div>`;

/** A studio's photo, a dark and a pale thing on white, laid on a ground (the owner's picture, 31 December 2026: a bag gone black on a dark page). */
const STUDIO = await studioPhoto();
const LAID = (ground, blend, mark) => page(`<div class="photo-table" data-ground="${mark}" style="width:240px;height:240px;background:${ground}"><img alt="" width="240" height="240" style="display:block;mix-blend-mode:${blend}" src="${STUDIO}"></div>`);

const TALL_PHOTO = `<img alt="" style="width:100%;height:100%;object-fit:contain" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='600'%3E%3Crect width='300' height='600' fill='%23cbd'/%3E%3C/svg%3E">`;

/** A sticky header that shrinks on scroll, with this style once it has: it keeps the page still only when it gives back what it lost. */
const SHRINKING = (style) => page(`<header id="bar" style="position:sticky;top:0;height:68px;margin:0;background:#fff"></header><h1 style="font-size:28px">Orders</h1>${`<p>${words}</p>`.repeat(12)}<script>addEventListener("scroll",()=>{bar.style.cssText+=scrollY>40?";${style}":";height:68px;margin-bottom:0"})</script>`);

/** A filter's panel, open over the products under its bar: a layer of its own only when it paints its ground. */
const PANEL = (style) => page(`<details open style="position:relative"><summary class="btn">Brand</summary><div style="position:absolute;z-index:20;top:100%;left:0;width:240px;padding:12px 16px;${style}"><p>Exclude out of stock</p></div></details><ul style="margin:0;padding:0;list-style:none"><li style="line-height:48px">Handwoven Dhakai Jamdani</li></ul>`);
/** A home whose opening is a photo as wide as the phone and a button far under it: a card's own, or the opening's. */
const OPENING = (card) => ({ page: "home", html: page(`<section style="margin:0 -16px"><article class="${card}"><img alt="" style="display:block;width:100%;height:560px;object-fit:cover" src="/media/lookbook.svg"><h2 style="padding:16px">Floor Lamp</h2><button class="btn" style="margin:24px 16px">Add to cart</button></article></section>`) });

/** A list of places over a checkout's fields: the theme's colours for the form had taken its ground away (the owner's phone, 1 January 2027). */
const PLACES = (ground) => page(`<label>Full name<br><input type="text" style="width:100%"></label>${["Get the receipt by email", "Delivery", "House, road, village or area", "Payment", "Cash on delivery"].map((each) => `<p style="margin:0;line-height:28px">${each}</p>`).join("")}<div style="position:fixed;inset:0;z-index:70;${ground}"><ul role="listbox" style="margin:0;padding:12px 24px;list-style:none">${["Bagerhat", "Bandarban", "Barguna"].map((name) => `<li role="option" style="min-height:48px">${name}</li>`).join("")}</ul></div>`);
/** What the button says once the product is in the cart, in half a phone's width (the owner's phone, 1 January 2027: it broke over two lines). */
const ADDED = (style) => page(`<div class="row" style="width:290px"><button class="btn" style="flex:1">Buy now</button><button class="btn main button-main" style="flex:1;position:relative" data-word="Added to your cart">Add to cart</button></div><style>.button-main[data-done]::before{content:"\\2713  " attr(data-done);position:absolute;inset:0;font:600 16px/20px Arial;${style}}</style>`);

/** `silent-setting` compares two pages: what a changed setting draws, beside the page without the change. */
export const SILENT_CASES = {
  same: [`<p>Jamdani</p>`, `<style>:root{--unused:red}</style><p>Jamdani</p>`],
  other: [`<p>Jamdani</p>`, `<p style="border-radius:8px;background:#eee">Jamdani</p>`],
  // The cart's sign and the weight of the icons' lines, 1 January 2027: a drawing in a box of the same size.
  sign: [`<svg width="24" height="24"><path d="M2 2h20v20H2z"/></svg>`, `<svg width="24" height="24"><path d="M2 2h20l-4 20H6z"/></svg>`],
  lines: [`<svg width="24" height="24" stroke="red"><path d="M2 2h20"/></svg>`, `<style>svg{stroke-width:3px}</style><svg width="24" height="24" stroke="red"><path d="M2 2h20"/></svg>`],
  // Noor's card edge, 29 December 2026: a line drawn beside the markup.
  edge: [`<p>Jamdani</p>`, `<style>p{position:relative}p::after{content:"";position:absolute;inset:0;border:1px solid #ddd}</style><p>Jamdani</p>`],
};

/** rule: { bad, good }: each a page, or `{ html, ...options }`. */
export const KNOWN_CASES = {
  "overlap": {
    // Noor's colour choice, 29 December 2026: each label as wide as its dot, so a name ran over the next dot.
    bad: [page(colours("width:44px")), page(`<div class="row"><button class="btn">Add to cart</button><button class="btn" style="margin-left:-20px">Buy now</button></div>`), PANEL(""), HEADER("color:#fff;", 68), PLACES("")],
    good: [PLACES("background:#fff"), PANEL("background:#fff;border:1px solid #7f8a83"), page(colours("")), HEADER("background:#fff;", 0), HEADER("background:#fff;", 68), page(`<a href="#" style="position:relative;display:block;width:160px;height:200px;background:#dde"><img alt="" width="160" height="200"><span style="position:absolute;left:8px;top:8px;background:#b3261e;color:#fff;padding:2px 6px;font-size:12px">-20%</span></a>`), page(`<a href="#" class="btn" style="position:relative;width:48px;min-width:0;padding:0"><svg width="24" height="24"><rect width="24" height="24"/></svg><span style="position:absolute;top:2px;right:2px;min-width:16px;border-radius:8px;background:#b3261e;color:#fff;font-size:12px;line-height:16px;text-align:center">3</span></a>`)],
  },
  "moment-breaks": {
    bad: [ADDED("display:grid;place-items:center"), page(`<button class="btn main button-main" style="position:relative">Add to cart</button><style>.button-main[data-done]{padding:0 40px}.button-main[data-done]::before{content:"\\2713 " attr(data-done);position:absolute;inset:0;font:600 16px/20px Arial}</style>`)],
    good: [ADDED("height:20px;margin:auto 0;overflow:clip;text-align:center").replace("Added to your cart", "Added\u00a0to\u00a0your\u00a0cart"), ADDED("display:grid;place-items:center").replace("Added to your cart", "Added")],
  },
  "buried": {
    // The owner's combination of 31 December 2026: goods that touch ran over the filters beside them.
    bad: [{ width: 1440, html: page(`<div style="display:grid;grid-template-columns:240px 1fr;gap:24px"><div><p>Home and living</p><p>Kitchen and table</p></div><div style="position:relative;margin-left:-160px;height:400px;background:#dde"></div></div>`) }],
    good: [{ width: 1440, html: page(`<div style="display:grid;grid-template-columns:240px 1fr;gap:24px"><div><p>Home and living</p><p>Kitchen and table</p></div><div style="position:relative;height:640px;background:#dde"></div></div>`) }, page(`<div style="position:sticky;top:0;height:60px;margin-bottom:-60px;background:#fff"></div><p>${words}</p>`)],
  },
  "cut-text": {
    bad: [TRIO(120), TRIO(60), page(`<div><h1 style="font-size:28px;line-height:1.1;margin:0">Bags &amp; Carry</h1><div style="position:relative;margin-top:-8px;height:80px;background:#fff">Price</div></div>`), page(`<p style="width:110px;overflow:hidden;white-space:nowrap;font-weight:700">৳11,11,11,110 onwards</p>`), page(`<h2 style="height:20px;overflow:hidden;line-height:20px;font-size:24px">Jamdani gypsy pieces</h2>`)],
    good: [TRIO(190), page(`<div><h1 style="font-size:28px;line-height:1.1;margin:0">Bags &amp; Carry</h1><div style="position:relative;margin-top:8px;height:80px;background:#fff">Price</div></div>`), page(`<p style="width:160px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Handwoven Dhakai Jamdani Saree in cotton</p>`), page(`<section style="overflow:hidden;margin:0 -16px"><div style="display:flex;overflow-x:auto;gap:12px">${"<p style='flex:none;width:200px'>Handwoven Dhakai Jamdani Saree</p>".repeat(3)}</div></section>`), page(`<p style="width:200px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${words}</p>`)],
  },
  "squeezed-text": {
    bad: [page(`<div class="row" style="width:300px"><p style="width:76px;flex:none">Nakshi Kantha Cushion Cover set</p><button class="btn">Add</button></div>`), page(`<p style="width:90px;overflow-wrap:anywhere">Unstitchedembroidery</p>`)],
    good: [page(`<p style="width:150px">Nakshi Kantha Cushion Cover set of two</p>`), page(`<p style="width:90px">Size<br>Colour<br>Fabric</p>`), page(`<h2 style="width:250px;font-size:48px;line-height:1.1">Winter shawls are here</h2>`)],
  },
  "lines-touch": {
    bad: [page(`<h2 lang="bn" style="width:260px;font-size:28px;line-height:.92;font-family:'Noto Sans Bengali','Hind Siliguri','Lohit Bengali',sans-serif">হাতে বোনা ঢাকাই জামদানি শাড়ি, সুতি ও রেশমের কুঁড়ি</h2>`)],
    good: [page(`<h2 lang="bn" style="width:260px;font-size:28px;line-height:1.5;font-family:'Noto Sans Bengali','Hind Siliguri','Lohit Bengali',sans-serif">হাতে বোনা ঢাকাই জামদানি শাড়ি, সুতি ও রেশমের কুঁড়ি</h2>`), page(`<h2 style="width:260px;line-height:1.1">Handwoven Dhakai Jamdani in cotton</h2>`)],
  },
  "long-lines": { width: 1280, bad: [page(`<p>${`${words} `.repeat(4)}</p>`)], good: [page(`<p style="max-width:680px">${`${words} `.repeat(4)}</p>`)] },
  "stray-mark": {
    bad: [page(`<a href="#" style="position:relative;display:inline-block;width:48px;height:48px"><svg width="24" height="24"><rect width="24" height="24"/></svg><span style="position:absolute;left:46px;top:-22px;width:20px;height:20px;border-radius:50%;background:#b3261e;color:#fff;font-size:12px;text-align:center">3</span></a>`), page(`<div style="position:relative;width:300px;height:300px">${TALL_PHOTO}<span style="position:absolute;left:8px;top:8px;background:#b3261e;color:#fff;font-size:12px;padding:2px 6px">New</span></div>`)],
    good: [page(`<a href="#" style="position:relative;display:inline-block;width:48px;height:48px"><svg width="24" height="24"><rect width="24" height="24"/></svg><span style="position:absolute;left:16px;top:-6px;width:20px;height:20px;border-radius:50%;background:#b3261e;color:#fff;font-size:12px;text-align:center">3</span></a>`), page(`<div style="position:relative;width:300px;height:300px;background:#eef">${TALL_PHOTO}<span style="position:absolute;left:8px;top:8px;background:#b3261e;color:#fff;font-size:12px;padding:2px 6px">New</span></div>`)],
  },
  "tight-line": {
    bad: [page(`<ul style="margin:0;padding:0;list-style:none"><li style="line-height:20px">Cotton and silk, woven by hand</li></ul><div style="margin-top:0;border-top:1px solid #7f8a83;padding-top:12px">Size and fit</div>`)],
    good: [page(`<div style="height:100px;overflow-y:auto"><div style="height:40px"></div><p style="border-bottom:1px solid #7f8a83;margin-top:58px;height:60px">Sarees</p></div><p style="margin-top:12px">Help</p>`), page(`<ul style="margin:0;padding:0;list-style:none"><li>Cotton and silk, woven by hand</li></ul><div style="margin-top:12px;border-top:1px solid #7f8a83;padding-top:12px">Size and fit</div>`), page(`<p>Read the <a href="#1" style="border-bottom:1px solid">return policy</a> before you order.</p>`)],
  },
  "sliver": {
    bad: [page(`<div style="margin:0 -16px;background:#e3ede6;padding:24px 16px">Stories</div><div style="margin:12px -16px 0;background:#e3ede6;padding:24px 16px">Stay in touch</div>`)],
    good: [page(`<div style="margin:0 -16px;background:#e3ede6;padding:24px 16px">Stories</div><div style="margin:64px -16px 0;background:#e3ede6;padding:24px 16px">Stay in touch</div>`)],
  },
  "small-target": {
    bad: [page(`<button class="btn" style="height:32px">Sort</button>`), page(`<nav style="display:grid"><a href="#1">Track your order</a><a href="#2">Returns</a><a href="#3">Delivery</a></nav>`)],
    good: [page(`<button class="btn">Sort</button>`), page(`<nav style="display:grid"><a href="#1" style="padding:10px 0">Track your order</a><a href="#2" style="padding:10px 0">Returns</a></nav>`), page(`<div style="display:flex;height:48px;width:200px;border:1px solid #7f8a83"><button aria-label="Less" style="flex:1;border:0;padding:0">-</button><button aria-label="More" style="flex:1;border:0;padding:0">+</button></div>`), page(`<p>Read our <a href="#1">return policy</a> before you order, or ask us.</p>`), page(`<button aria-label="Close" style="position:relative;width:24px;height:24px;border:0;padding:0"><style>button::after{content:"";position:absolute;inset:-12px}</style></button>`)],
  },
  "uneven-row": {
    bad: [page(`<div class="row"><input type="text" value="saree" aria-label="Search"><button class="btn" style="height:40px">Go</button></div>`)],
    good: [page(`<div class="row"><input type="text" value="saree" aria-label="Search"><button class="btn">Go</button></div>`)],
  },
  "uneven-baseline": {
    bad: [page(`<div style="display:flex;gap:8px;align-items:center"><span style="font-size:24px;font-weight:700">৳15,725</span><s style="font-size:14px">৳18,500</s></div>`)],
    good: [page(`<div style="display:flex;gap:8px;align-items:baseline"><span style="font-size:24px;font-weight:700">৳15,725</span><s style="font-size:14px">৳18,500</s></div>`)],
  },
  "uneven-edge": {
    bad: [page(`<div><h2>Details</h2><p>Cotton and silk.</p><p style="padding-left:4px">Dry clean only.</p><p>Made in Tangail.</p></div>`)],
    good: [page(`<div><h2>Details</h2><p>Cotton and silk.</p><p>Dry clean only.</p><blockquote>Lovely.</blockquote></div>`), page(`<div style="width:300px"><h2>Details</h2><p>Cotton and silk.</p><button class="btn" style="width:100%;border:0">Have a gift card? Pay with it next</button></div>`)],
  },
  "off-scale": { bad: [page(`<p style="font-size:15px">Cash on delivery</p>`)], good: [page(`<p style="font-size:14px">Cash on delivery</p>`)] },
  "too-many-styles": {
    bad: [page([12, 14, 16, 22, 24, 26, 28, 48].map((size) => `<p style="font-size:${size}px">Jamdani</p>`).join(""))],
    good: [page([12, 14, 16, 24, 28].map((size) => `<p style="font-size:${size}px">Jamdani</p>`).join(""))],
  },
  "contrast": {
    bad: [page(`<p style="color:#9a9a9a">Delivery in two days</p>`), page(`<div style="width:300px;height:160px;padding:24px;color:#fff;background:linear-gradient(#eee,#ccc)"><h2>Eid edit</h2></div>`), page(`<label>Phone<br><input type="text" style="border-color:#e5e5e5"></label>`), page(`<div style="position:relative;width:300px;height:160px;padding:120px 16px 0;background:#2b2b2b;color:#fff">Eid edit<span style="position:absolute;inset:auto 0 0;height:40px;background:linear-gradient(to bottom,transparent,#fff);pointer-events:none"></span></div>`)],
    good: [
      // What scrolls fades out: over a bar that stays, and at the foot of a box that scrolls.
      page(`<style>.bar{position:sticky;bottom:0;background:#fff}.bar::before{content:"";position:absolute;inset-inline:0;bottom:100%;height:24px;background:linear-gradient(to bottom,transparent,#fff);pointer-events:none}</style><div style="height:558px"></div><p style="background:#111;color:#fff;margin:0">Free size with blouse piece</p><div class="bar"><button class="btn">Add to cart</button></div><div style="height:120px"></div>`),
      page(`<div style="position:relative;height:120px"><div style="height:120px;overflow-y:auto"><div style="height:98px"></div><p style="background:#111;color:#fff">Size: M</p><div style="height:120px"></div></div><div style="position:absolute;inset:auto 0 0;height:24px;background:linear-gradient(to top,#fff,transparent);pointer-events:none"></div></div>`),
      page(`<p style="color:#59635d">Delivery in two days</p>`), page(`<div style="width:300px;height:160px;padding:24px;color:#fff;background:linear-gradient(#333,#111)"><h2>Eid edit</h2></div>`), page(`<label>Phone<br><input type="text"></label>`),
      // No shade under the words is the merchant's own choice, and the theme editor tells him how they read.
      page(`<div data-words-bare style="width:300px;height:160px;padding:24px;color:#fff;background:linear-gradient(#eee,#ccc)"><h2>Eid edit</h2></div>`),
      // Words on their way under a bar, as the buyer scrolls.
      page(`<header style="position:sticky;top:0;height:60px;margin:0 -16px;background:#18201c"></header>${`<p>${words}</p>`.repeat(12)}<script>addEventListener("load",()=>scrollTo(0,107))</script>`)],
  },
  "focus-ring": {
    focus: true,
    bad: [page(`<div style="background:#111;padding:20px"><style>button:focus-visible{outline:2px solid #18201c;outline-offset:2px}</style><button class="btn">Menu</button></div>`), page(`<div style="overflow:hidden;width:200px"><style>button:focus-visible{outline:2px solid #18201c;outline-offset:2px}</style><button class="btn">Menu</button></div>`)],
    good: [page(`<div style="background:#111;padding:20px"><style>button:focus-visible{outline:2px solid #fff;outline-offset:2px}</style><button class="btn">Menu</button></div>`)],
  },
  "two-next-steps": {
    bad: [page(`<div class="row"><button class="btn main">Add to cart</button><button class="btn main">Buy now</button></div>`)],
    good: [page(`<div class="row"><button class="btn">Add to cart</button><button class="btn main">Buy now</button></div>`), page(`<header><a href="#" class="btn main">Log in</a></header><button class="btn main">Buy now</button>`), page(`<ul style="list-style:none;padding:0;display:flex;gap:8px"><li><button class="btn main">Add</button></li><li><button class="btn main">Add</button></li></ul>`)],
  },
  "next-step-hidden": {
    kind: "product",
    bad: [OPENING("lead"), { buyBar: false, html: page(`<div style="height:680px;background:#dde"></div><h1 style="font-size:26px">Saree</h1><p style="font-size:22px">৳6,500</p><div data-buy-part="actions"><button class="btn main" style="width:100%">Add to cart</button></div>`) }, page(`<div style="height:620px;background:#dde"></div><h1 style="font-size:26px">Saree</h1><p style="font-size:22px">৳6,500</p><div data-buy-part="actions"><button class="btn main" style="width:100%">Add to cart</button></div>`)],
    good: [OPENING("product-card"), { buyBar: false, html: page(`<div style="height:520px;background:#dde"></div><h1 style="font-size:26px">Saree</h1><p style="font-size:22px">৳6,500</p><div data-buy-part="actions"><button class="btn main" style="width:100%">Add to cart</button></div>`) }, page(`<div style="height:620px;background:#dde"></div><h1 style="font-size:26px">Saree</h1><p style="font-size:22px">৳6,500</p><div data-buy-part="actions"><button class="btn" disabled style="width:100%">Sold out</button></div>`), page(`<div style="height:620px;background:#dde"></div><h1 style="font-size:26px">Saree</h1><div data-sticky-buy style="position:fixed;inset:auto 0 0;padding:8px 16px;background:#fff" class="row"><span>৳6,500</span><button class="btn main" style="flex:1">Add to cart</button></div>`), page(`<div style="height:360px;background:#dde"></div><h1 style="font-size:26px">Saree</h1><p style="font-size:22px">৳6,500</p><div data-buy-part="actions"><button class="btn main" style="width:100%">Add to cart</button></div>`)],
  },
  "layout-shift": {
    shift: true,
    bad: [page(`<p id="late">Price</p><div style="height:300px;background:#dde">Photo</div><script>setTimeout(()=>{late.style.height="160px"},120)</script>`), SHRINKING("height:56px")],
    good: [page(`<p id="late">Price</p><div style="height:300px;background:#dde">Photo</div><script>setTimeout(()=>{late.style.opacity=".9"},120)</script>`), SHRINKING("height:56px;margin-bottom:28px"), page(`<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start"><div>${`<p>${words}</p>`.repeat(6)}</div><section style="position:sticky;top:16px"><h2>Total</h2></section></div>`)],
  },
  "covered": {
    focus: true,
    bad: [page(`<header style="position:fixed;inset:0 0 auto;height:80px;background:#fff;margin:0"></header><a href="#reviews" class="btn">Reviews</a><div style="height:900px"></div><section id="reviews"><h2>Reviews</h2></section><div style="height:900px"></div>`)],
    good: [page(`<style>html{scroll-padding-top:96px}</style><header style="position:fixed;inset:0 0 auto;height:80px;background:#fff;margin:0"></header><div style="height:90px"></div><a href="#reviews" class="btn">Reviews</a>${`<p>${words}</p>`.repeat(9)}<section id="reviews"><h2>Reviews</h2></section>${`<p>${words}</p>`.repeat(9)}`)],
  },
  "corners": {
    bad: [page(`<div style="width:200px;height:200px;border:1px solid #7f8a83;border-radius:14px"><div style="width:100%;height:100px;background:#17493a"></div></div>`), page(`<div style="width:200px;padding:4px;border-radius:8px;background:#e3ede6"><div style="height:60px;border-radius:14px;background:#17493a"></div></div>`)],
    good: [page(`<div style="width:300px;border-radius:20px 20px 0 0;background:#e3ede6"><div style="height:26px;border-radius:20px 20px 0 0;background:#dbe6df"></div><p style="padding:8px 16px">Cart</p></div>`), page(`<div style="width:200px;height:200px;border:1px solid #7f8a83;border-radius:14px;overflow:hidden"><div style="width:100%;height:100px;background:#17493a"></div></div>`), page(`<div style="width:200px;padding:4px;border-radius:12px;background:#e3ede6"><div style="height:60px;border-radius:8px;background:#17493a"></div></div>`)],
  },
  "hole": { bad: [page(`<h2>Reviews</h2><div style="height:260px"></div><h2>You may also like</h2>`),
    // The chosen colour had one photo: it took half of the grid, and nothing the other half (the owner's picture, 31 December 2026).
    { html: GRID(PHOTO()), width: 1440 },
    // A product without a photo kept to the left, and the right half of the page held nothing.
    { html: `<!doctype html><html lang="en">${BASE}<p style="text-align:right">Cart</p><div style="width:520px">${`<p>${words}</p><p>${words}</p><button class="btn">Add to cart</button>`.repeat(6)}</div></main></html>`, width: 1440 }], good: [
    { html: GRID(PHOTO("grid-column:1/-1")), width: 1440 },
    { html: GRID(PHOTO() + PHOTO()), width: 1440 },
    page(`<h2>Reviews</h2><div style="height:80px"></div><h2>You may also like</h2>`),
    // Words in a box that hides what leaves it are there; a bar at the screen's edge is no part of the page's order.
    page(`<h2>Reviews</h2><section style="overflow:hidden">${`<p>${words}</p>`.repeat(4)}</section><h2>You may also like</h2>`),
    page(`<h2>Reviews</h2><div style="position:fixed;inset:auto 0 0;height:56px;background:#fff">Add to cart</div>`),
    // Slides share the tallest one's height.
    page(`<div style="display:flex;overflow-x:auto"><p style="flex:none;width:320px;height:300px">Eid edit</p><p style="flex:none;width:320px;height:300px">${words}</p></div><h2>You may also like</h2>`),
  ] },
  "adrift": {
    // The filters of three themes, 31 December 2026: at the head of the phone, the page in sight under their button.
    bad: [page(`<h1>Shoes</h1><dialog open aria-modal="true" style="position:fixed;inset:0;margin:0;border:0;padding:16px;box-sizing:border-box;width:100%;max-width:none;height:600px;background:#fff"><h2>Filter</h2><button class="btn">Show 11</button></dialog>`)],
    good: [page(`<h1>Shoes</h1><dialog open aria-modal="true" style="position:fixed;inset:auto 0 0;margin:0;border:0;padding:16px;box-sizing:border-box;width:100%;max-width:none;height:600px;background:#fff"><h2>Filter</h2><button class="btn">Show 11</button></dialog>`)],
  },
  "on-the-thing": { bad: [THING(true)], good: [THING(false)] },
  "sticks-out": {
    // The theme page's own picture, 31 December 2026: a card with a shape of its own in a row its neighbour makes higher.
    bad: [TWO("")], good: [TWO("width:100%;"), page(`<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;overflow-x:auto"><div style="width:400px;height:80px;background:#dde"></div><div style="height:80px;background:#dde"></div></div>`)],
  },
  "run-together": {
    // The reviewer's picture, 31 December 2026: "All Footwear Bags & Carry" under two round photos.
    bad: [NAMES(2)], good: [NAMES(12)],
  },
  "whose": { bad: [SHELF(6)], good: [SHELF(28)] },
  "no-air": { bad: [FOOT(0)], good: [FOOT(40)] },
  "cut-photo": {
    // A photo's name says what it is: the gallery's product photos are `product-<n>`.
    bad: [page(`<style>:root{--theme-image-fit:contain}</style><img alt="" src="/media/product-1.svg" style="width:300px;height:300px;object-fit:cover">`), FILLED("")],
    good: [FILLED(" data-filled"), page(`<style>:root{--theme-image-fit:contain}</style><img alt="" src="/media/product-1.svg" style="width:300px;height:300px;object-fit:contain">`), page(`<style>:root{--theme-image-fit:cover}</style><img alt="" src="/media/product-1.svg" style="width:300px;height:300px;object-fit:cover">`)],
  },
  "paper": {
    bad: [{ state: "print", html: page(`<h1>Order 1042</h1><p>৳2,560 to pay</p><a href="#" class="btn main">Pay now</a>`) }, { state: "print", html: page(`<p>৳2,560 to pay</p>`) }],
    good: [{ state: "print", html: page(`<h1 style="font-size:28px">Order 1042</h1><p>৳2,560 to pay, <a href="#">at the shop</a></p>`) }],
  },
  "photo-truth": {
    bad: [LAID("#2a201a", "multiply", "scene"), LAID("#f1e7d9", "normal", "white"), LAID("#ffd54a", "darken", "white")],
    good: [LAID("#f1e7d9", "darken", "white"), LAID("#2a201a", "normal", "scene")],
  },
  "picture-frame": {
    bad: [
      // The store says 320 x 128 and the page draws it higher; it should show whole and is cut.
      { said: [{ section: "s", path: "mediaId", fit: "fill", grows: false, width: 320, height: 128 }], html: PICTURED("height:180px", "cover") },
      { said: [{ section: "s", path: "mediaId", fit: "whole", grows: false, width: 320, height: 128 }], html: PICTURED("height:128px", "cover") },
    ],
    good: [
      { said: [{ section: "s", path: "mediaId", fit: "whole", grows: false, width: 320, height: 128 }], html: PICTURED("height:128px", "contain") },
      // Long words made the banner higher than its picture asks.
      { said: [{ section: "s", path: "mediaId", fit: "fill", grows: true, width: 320, height: 128 }], html: PICTURED("height:180px", "cover") },
    ],
  },
  "stretched-photo": {
    bad: [page(`<img alt="" width="200" height="100" style="width:200px;height:200px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='100'%3E%3Crect width='200' height='100'/%3E%3C/svg%3E">`)],
    good: [page(`<img alt="" width="200" height="100" style="width:200px;height:200px;object-fit:contain" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='100'%3E%3Crect width='200' height='100'/%3E%3C/svg%3E">`)],
  },
};

export async function runKnownCases() {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch(browserOptions());
  const wrong = [];
  let drawn = 0;
  try {
    for (const [name, pair] of Object.entries(SILENT_CASES)) {
      const page = await browser.newPage();
      const seen = [];
      for (const body of pair) { await page.setContent(`<!doctype html><body>${body}`); seen.push((await page.evaluate(pageFingerprint)).split("-")[0]); }
      if ((seen[0] === seen[1]) !== (name === "same")) wrong.push(`silent-setting: ${name === "same" ? "sees a change where there is none" : "misses a change"}`);
      await page.close();
    }
    for (const rule of Object.keys(DESIGN_RULES)) if (!KNOWN_CASES[rule] && rule !== "silent-setting") wrong.push(`${rule}: no known-bad page`);
    for (const [rule, { width = 360, kind = "page", focus = false, shift = false, bad, good }] of Object.entries(KNOWN_CASES)) {
      for (const [expected, pages] of [[true, bad], [false, good]]) for (const [index, drawing] of pages.entries()) {
        const { html, said = null, width: own = width, ...told } = typeof drawing === "string" ? { html: drawing } : drawing;
        const page = await browser.newPage({ viewport: { width: own, height: own < 1000 ? 660 : 900 } });
        await page.addInitScript(CLS_INIT);
        // A document of its own, so the init script and layout shifts work as on a real page.
        await page.route("http://known.test/", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
        await page.route("http://known.test/media/*", (route) => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="600"><rect width="300" height="600" fill="#cbd"/></svg>` }));
        await page.goto("http://known.test/");
        if (shift) await page.waitForTimeout(400);
        const measured = await page.evaluate(measureDesign, { touch: own < 768, page: kind, state: "top", ...told });
        measured.scrollY = 0;
        const rules = new Set([...measured.findings, ...await contrastFindings(page, measured), ...await photoFindings(page), ...(said ? pictureFrameFindings(said, await page.evaluate(framesInPage)) : [])].map((finding) => finding.rule));
        if (rule === "moment-breaks") for (const finding of await page.evaluate(measureMoments)) rules.add(finding.rule);
        if (focus) { await page.keyboard.press("Tab"); for (const finding of await page.evaluate(measureFocus, {})) rules.add(finding.rule); }
        if (shift && ((await page.evaluate(() => window.__galleryCls)) > 0.05 || (await page.evaluate(measureScrollJump)) !== null)) rules.add("layout-shift");
        drawn += 1;
        if (rules.has(rule) !== expected) wrong.push(`${rule}: ${expected ? "missed its bad page" : "reports its good page"} ${index + 1}`);
        // A good page is good by every rule.
        else if (!expected && rules.size > 0) wrong.push(`${rule}: its good page ${index + 1} is reported by ${[...rules].join(", ")}`);
        await page.close();
      }
    }
    wrong.push(...await usePressCases(browser));
  } finally {
    await browser.close();
  }
  console.log(wrong.length ? wrong.join("\n") : `Every rule reports its bad pages and leaves its good ones alone (${drawn} pages looked at under ${Object.keys(DESIGN_RULES).length} rules, the ones to use under ${Object.keys(PRESS_RULES).length}).`);
  return wrong.length ? 1 : 0;
}

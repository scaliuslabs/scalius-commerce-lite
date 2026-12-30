// What each rule of `--press` must report, and what it must leave alone:
// small shops that go wrong when they are used, and one as near to each as a
// good shop comes. `pnpm quality:storefront --known-cases` uses them all. A
// new rule starts here; a false alarm on a real page becomes a good page here.
import { buyer, installOn } from "./buyer.mjs";
import { PRESS_RULES } from "./press-page.mjs";

const BASE = `<style>
*{box-sizing:border-box}body{margin:0;font:16px/1.5 Arial,sans-serif;color:#18201c;background:#fff}main{padding:16px}h1,h2,p{margin:0 0 12px}fieldset{border:0;margin:0 0 16px;padding:0;min-width:0}
button,a.btn,select,input{height:44px;min-width:60px;padding:0 14px;border:1px solid #7f8a83;border-radius:6px;background:#fff;color:inherit;font:16px Arial}
[aria-pressed=true]{background:#18201c;color:#fff}img{display:block}.photo{width:320px;height:320px}[data-gallery-photo]{background:#f2f2f2}[data-gallery-photo] img{mix-blend-mode:darken}[hidden]{display:none!important}
</style>`;
const page = (body) => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">${BASE}<main>${body}</main></html>`;
const filler = (count) => `<p>Handwoven on a pit loom in Narayanganj from a cotton and silk blend, chosen for its soft drape.</p>`.repeat(count);
const PHOTO = (colour) => `/media/${colour}.svg`;

/** A product with two colours; `choose` is what a press does beside marking the choice. */
const product = ({ choose = "", above = "", below = "", mark = "each.setAttribute('aria-pressed',String(each===button))", colours = ["Black", "Maroon"], price = "৳2,450", after = filler(8) } = {}) => page(`
<h1>Cotton Panjabi</h1>${above}<img id="photo" class="photo" alt="Black" src="${PHOTO("black")}">
<p data-sx-buy="price" id="price">${price}</p>
<fieldset data-buy-part="options" data-sx-buy="option-group" data-option-definition-id="color"><legend>Colour</legend><div data-sx-buy="option-values">${colours.map((colour, index) => `<button type="button" data-sx-buy="option" data-option-value="${colour}" aria-pressed="${index === 0}">${colour}</button> `).join("")}</div></fieldset>
<p id="note" hidden>Only two left in this colour, order today.</p>${below}${after}
<script>const buttons=[...document.querySelectorAll('[data-sx-buy="option"]')];for(const button of buttons)button.addEventListener("click",()=>{for(const each of buttons){${mark}}${choose}})</script>`);
const swap = "photo.src=button.dataset.optionValue==='Black'?'/media/black.svg':'/media/maroon.svg';";

/** The buy bar as the store's own stands on the page. */
const bar = (words, price = "৳2,450", at = "bottom:0") => `<div data-sticky-buy style="position:fixed;inset-inline:0;${at};padding:8px 16px;background:#fff;border-top:1px solid #ccc;display:flex;justify-content:space-between"><span data-sticky-buy-price>${price}</span><button type="button" data-sticky-buy-action data-choose-label="Choose options" onclick="this.textContent=this.textContent==='Added'?'Added again':'Added'">${words}</button></div>`;
const button = (script, words = "Show the size chart") => page(`<h1>Sizes</h1><button type="button" id="b">${words}</button><p id="out">Chest 38 in</p>${filler(8)}<script>let n=0;b.addEventListener("click",()=>{n+=1;${script}})</script>`);
const dialog = ({ open = "d.showModal()", close = "d.addEventListener('click',(event)=>{if(event.target===d)d.close()});", body = `<h2>Size chart</h2><button type="button" onclick="d.close()">Close</button>`, tag = "" } = {}) => page(`<h1>Sizes</h1><button type="button" id="b" aria-haspopup="dialog">Size chart</button>${filler(3)}<dialog id="d" ${tag}>${body}</dialog><script>b.addEventListener("click",()=>{${open}});${close}</script>`);

/** A strip that goes on while the pointer rests at its end. */
const resting = (move, every, leave = "clearInterval(run)", asked = "if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;") => ({ touch: false, html: page(`<h1>Photos</h1><div id="strip" style="overflow-x:auto;white-space:nowrap;width:420px">${"<span style='display:inline-block;width:200px;height:120px'>Loom</span>".repeat(14)}</div>${filler(3)}<script>let run;strip.addEventListener("mousemove",(event)=>{clearInterval(run);${asked}if(event.offsetX<0)return;const box=strip.getBoundingClientRect();if(event.clientX>box.right-40)run=setInterval(()=>{${move}},${every})});strip.addEventListener("mouseleave",()=>{${leave}})</script>`) });
/** The browser's own wait: `delay` before it opens, half a second before it closes. */
const menu = (name, delay = "nav li ul{transition:visibility 0s .5s}nav li:hover ul{transition-delay:.3s}") => page(`<style>nav ul{list-style:none;margin:0;padding:0}nav li{position:relative;display:inline-block;padding:10px}nav li ul{visibility:hidden;position:absolute;top:100%;left:0;background:#fff;width:200px}nav li:hover ul{visibility:visible}${delay}</style></main><header><nav><ul><li>${name}<ul><li><a href="/a">Sarees</a></li><li><a href="/b">Kurti</a></li></ul></li></ul></nav></header><main><h1>Shop</h1>${filler(3)}`);

const slowMenu = menu(`<a href="/w">Women</a><button type="button" aria-expanded="false" aria-label="Women menu" onclick="const open=this.getAttribute('aria-expanded')==='true';this.setAttribute('aria-expanded',String(!open));this.nextElementSibling.style.cssText=open?'':'visibility:visible'">+</button>`);
const ADD = (script = "this.textContent='Added '+(this.n=(this.n||0)+1)") => `<div data-buy-part="actions"><button type="button" data-sx-buy="add" onclick="${script}" style="width:200px">Add to cart</button></div>`;
/** Every press on Add puts `lines` new lines into the browser's cart. */
const cart = (key) => `const cart=JSON.parse(localStorage.getItem('cart:v3')||'{&quot;items&quot;:{}}');const at=${key};cart.items[at]={quantity:(cart.items[at]?.quantity||0)+1};localStorage.setItem('cart:v3',JSON.stringify(cart));this.textContent='Added '+cart.items[at].quantity+Object.keys(cart.items).length`;
const soldOut = (choose) => product({ choose, below: ADD() }).replace('data-option-value="Maroon"', 'data-option-availability="sold_out" data-option-value="Maroon"');
const form = (refuse) => page(`<h1>Your details</h1><form novalidate onsubmit="event.preventDefault();n.setAttribute('aria-invalid','true');e.hidden=false;${refuse}"><label for="n">Name</label><input id="n" name="name"><p id="e" role="alert" hidden>Enter your name.</p><p>We call this name at the door.</p><button type="submit">Place order</button></form>`);
const row = (width, item) => page(`<h1>Colours</h1><div style="display:flex;gap:8px;overflow-x:auto;width:${width}px">${`<a href="/p" style="flex:none;width:${item}px;height:60px;background:#eee">Black</a>`.repeat(9)}</div>`);
/** Thumbnails on a computer; `on` is what pointing at one does. */
const strip = (on) => ({ touch: false, html: page(`<h1>Panjabi</h1><img id="photo" class="photo" alt="" data-desktop-main-image src="/media/a.svg"><div id="rail" style="height:300px;width:100px;overflow-y:auto">${[..."abcdefgh"].map((name) => `<button type="button" data-gallery-thumbnail data-media-kind="image" data-media-url="/media/${name}.svg" aria-label="Photo ${name}" style="display:block;width:80px;height:80px;margin:0 0 10px">${name}</button>`).join("")}</div>${filler(3)}<script>const show=(button)=>{photo.src=button.dataset.mediaUrl};let wait;for(const button of rail.children){button.onclick=()=>{show(button);button.style.background='#ddd'};button.addEventListener("mouseenter",()=>{${on}});button.addEventListener("mouseleave",()=>clearTimeout(wait))}</script>`) });
const zoom = (on) => ({ touch: false, html: page(`<h1>Panjabi</h1><div data-desktop-image-zoom style="position:relative;width:400px;height:400px"><img class="photo" alt="" src="/media/a.svg"><div id="layer" data-desktop-zoom-layer style="position:absolute;inset:0;background:#7a1f2b;opacity:0">.</div></div><script>let wait;const box=document.querySelector("[data-desktop-image-zoom]");box.addEventListener("mouseenter",()=>{${on}});box.addEventListener("mouseleave",()=>{clearTimeout(wait);layer.style.opacity=0})</script>`) });
const grows = (rule) => page(`<style>#more{transition:margin-top .3s}${rule}</style><h1>Sizes</h1><button type="button" id="b" data-buy-part="x" data-sx-buy="option" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true');more.style.marginTop='1px'">M</button><p id="more">Chest 38 in</p>`);

/** Colours on a phone: `count` of them, in rows of `wide` px, the label with or without their number. */
/** A product's photo on a table. */
const lying = (table, photo) => page(`<h1>Tee</h1><div data-gallery-photo="a" style="${table}"><img class="photo" alt="Tee" src="/media/a.svg" style="${photo}"></div>`);
/** Swatches, or (`words`) colours that are only named. */
const colours = (count, { wide = 40, row_ = "flex-wrap:wrap", label = "Colour", words = false } = {}) => page(`<h1>Tee</h1><fieldset data-sx-buy="option-group" data-option-definition-id="color"><legend>${label}</legend><div data-sx-buy="option-values" style="display:flex;gap:8px;${row_}">${Array.from({ length: count }, (_, at) => `<button type="button" data-sx-buy="option" data-option-value="C${at}" aria-pressed="${at === 0}" aria-label="Colour ${at + 1}" onclick="for(const each of this.parentElement.children)each.setAttribute('aria-pressed',String(each===this))" style="flex:none;min-width:0;width:${wide}px;padding:0">${words ? "" : '<i data-option-swatch style="display:inline-block;width:8px;height:8px;background:#a33"></i>'}${at + 1}</button>`).join("")}</div></fieldset>`);
const two = (second) => page(`<h1>Tee</h1><div data-buy-part="actions"><button type="button" data-sx-buy="add" style="background:#eee;border:0" onclick="this.textContent+='.'">Add to cart</button> <button type="button" data-sx-buy="buy" style="${second}" onclick="this.textContent+='.'">Buy now</button></div>`);
const HELD = "<script>if(!localStorage.getItem('cart:v3'))localStorage.setItem('cart:v3',JSON.stringify({items:Object.fromEntries(Array.from({length:LINES},(_,at)=>['l'+at,{quantity:1}]))}))</script>";
/** A cart page: `held` lines in the browser, `drawn` on the page, its form or not. */
const cartPage = (held, drawn, form, minus = "Remove") => ({ row: { page: "cart" }, html: page(`${HELD.replace("LINES", held)}<h1>Cart</h1>${Array.from({ length: drawn }, (_, at) => `<div style="height:130px"><p data-part="line-title">Tee ${at + 1}</p><div data-part="line-quantity"><button type="button" aria-label="${minus}" onclick="this.style.background='#eee'">-</button> <span>1</span> <button type="button" aria-label="More" onclick="this.style.background=this.style.background?'':'#eee'">+</button></div></div>`).join("")}${form ? `<form onsubmit="return false"><div style="border:1px solid #7f8a83;height:56px;padding:4px 12px;border-radius:6px"><label for="n" style="display:block;font-size:14px;line-height:18px">Address</label><input id="n" name="shippingAddress" style="border:0;height:24px;padding:0;width:280px"></div></form>` : ""}`) });
const list = (body) => ({ row: { page: "category" }, html: page(`<h1>Women</h1>${body}`) });
const facts = (names) => `<ul data-card-facts style="padding:0;list-style:none">${names.map((name) => `<li data-fact="${name}">${name} 8</li>`).join("")}</ul>`;
const filters = (names) => names.map((name) => `<details class="catalog-facet"><summary class="catalog-facet-summary" style="padding:12px 0"><span>${name}</span></summary><p>All</p></details>`).join("");
/** A shelf of `count` goods; more of them by `more`. */
const shelf = (count, more, script = "") => ({ ...list(`<ul id="goods" style="display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:0;list-style:none">${Array.from({ length: count }, (_, at) => `<li style="height:200px"><a href="/products/p${at}" style="display:block;height:48px">Tee ${at}</a></li>`).join("")}</ul>${more}<script>const add=()=>{const from=goods.children.length;for(let at=from;at<from+24;at+=1)goods.insertAdjacentHTML("beforeend",'<li style="height:200px"><a href="/products/p'+at+'" style="display:block;height:48px">Tee '+at+'</a></li>')};${script}</script>`) });
const twoFields = (mark) => page(`<h1>You</h1><form novalidate onsubmit="event.preventDefault();${mark}"><label for="a">Name</label><input id="a" name="a" required><p id="e" role="alert" hidden>Enter what is missing.</p><label for="b">Street</label><input id="b" name="b" required><p><button type="submit">Place order</button></p></form>`);
const part = (name, style = "height:48px") => `<details data-product-part><summary style="${style}">${name}</summary><p>Cotton.</p></details>`;
const reading = (style) => ({ touch: false, html: page(`<h1>Loom</h1><div data-rich-content style="${style}"><p>${"Handwoven on a pit loom in Narayanganj from a cotton and silk blend. ".repeat(4)}</p></div>`) });

/** rule: { bad, good }: each a page, or `{ html, touch, row }`. */
export const PRESS_CASES = {
  "pays-under-finger": {
    // 30 December 2026: a payment method folds up over the pressed one, whose "Pay" comes under the finger.
    bad: [page(`<h1>Payment</h1><div><button type="button" id="cash" aria-pressed="true">Cash</button><p id="fold" style="height:48px;margin:0">Pay at the door</p></div><div><button type="button" id="card" aria-pressed="false" onclick="cash.setAttribute('aria-pressed','false');this.setAttribute('aria-pressed','true');fold.hidden=true;pay.hidden=false">Card</button><p style="margin:0"><button type="button" id="pay" hidden onclick="this.style.color='#555'">Pay 3,110</button></p></div>`),
      page(`<h1>Cart</h1>${["Saree", "Tee", "Rug"].map((name) => `<p style="margin:0;height:60px"><button type="button" aria-label="Remove ${name}" onclick="this.parentElement.remove()">x</button> ${name}</p>`).join("")}`)],
    good: [page(`<h1>Payment</h1><button type="button" aria-pressed="true" onclick="this.setAttribute('aria-pressed','true');this.nextElementSibling.setAttribute('aria-pressed','false')">Cash</button><button type="button" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true');this.previousElementSibling.setAttribute('aria-pressed','false')">Card</button><p style="margin-top:40px"><button type="button" onclick="this.textContent='Paying '+(this.n=(this.n||0)+1)">Pay 3,110</button></p>`)],
  },
  "dead-press": { bad: [button(""), button("console.debug('later')")], good: [button("out.textContent='Chest '+(38+n)+' in'"),
    // A long text folds away slowly, and nothing under it was on the screen.
    page(`<style>details::details-content{height:0;overflow:clip;transition:height .2s,content-visibility .2s allow-discrete}details[open]::details-content{height:2400px}</style><h1>Tee</h1><details open><summary style="padding:12px 0">Description</summary>${filler(12)}</details>`),
    // An island draws inside an element without a box.
    page(`<h1>Sizes</h1><div style="display:contents"><button type="button" onclick="o.textContent+=' in'">Show</button><p id="o">38</p></div>`), button("b.setAttribute('aria-pressed',String(n%2===1))"),
    // A new page, a choice that is already made, a link to another shop.
    page(`<h1>Shop</h1><a class="btn" href="/other">Sarees</a>`), product({ colours: ["Black"] })] },
  "page-scrolled": {
    // 30 December 2026: the chosen photo's thumbnail stood below the fold, and scrollIntoView took the page along.
    bad: [
      // Room kept for a bar that stays at the top: its own controls never count as in sight.
      page(`<style>html{scroll-padding-top:72px}main{padding:0}header{position:sticky;top:0;padding:10px;background:#fff}</style><header data-sticky-header><a href="/" class="btn">Shop</a><button type="button" id="cart" onclick="this.textContent='Cart, open'">Cart</button></header>${filler(60)}`),
      product({ choose: `${swap}thumbs.children[buttons.indexOf(button)].scrollIntoView({behavior:'smooth',block:'nearest'});`, below: `${filler(9)}<div id="thumbs" style="display:flex;gap:8px;overflow-x:auto"><img alt="" src="/media/black.svg" width="88" height="88"><img alt="" src="/media/maroon.svg" width="88" height="88"></div>` }),
      product({ choose: `${swap}scrollTo({top:0,behavior:'instant'});`, above: filler(9) }),
      // 30 December 2026: Back out of a sheet led to where the page had stood before a reload; only its own cross showed it.
      dialog({ body: `<h2>Size chart</h2><button type="button" onclick="d.close();window.scrollTo({top:900,behavior:'instant'})">Close</button>` }).replace("<dialog", `${filler(40)}<dialog`),
    ],
    good: [
      page(`<style>html{scroll-padding-top:72px}main{padding:0}header{position:sticky;top:0;padding:10px;background:#fff}header *{scroll-margin-top:-72px}</style><header data-sticky-header><a href="/" class="btn">Shop</a><button type="button" id="cart" onclick="this.textContent='Cart, open'">Cart</button></header>${filler(60)}`),
      // A bar that goes with the page: the keyboard on it leads back to it.
      page(`<style>main{padding:0}header{padding:10px}</style><header data-sticky-header><a href="/" class="btn">Shop</a><button type="button" id="cart" onclick="this.textContent='Cart, open'">Cart</button></header>${filler(60)}`),
      // Only the strip moves; a link inside the page is asked to go there; a refused form shows its first field.
      product({ choose: `${swap}thumbs.scrollLeft=buttons.indexOf(button)*96;`, below: `${filler(9)}<div id="thumbs" style="display:flex;gap:8px;overflow-x:auto;width:120px"><img alt="" src="/media/black.svg" width="88" height="88"><img alt="" src="/media/maroon.svg" width="88" height="88"></div>` }),
      page(`<h1>Cotton Panjabi</h1><a class="btn" href="#details">View details</a>${filler(12)}<h2 id="details">Details</h2>${filler(12)}`),
      page(`<h1>Your details</h1><form novalidate onsubmit="event.preventDefault();n.setAttribute('aria-invalid','true');e.hidden=false;n.scrollIntoView({block:'center'});n.focus({preventScroll:true})"><label for="n">Name</label><input id="n" name="name"><p id="e" role="alert" hidden>Enter your name.</p>${filler(12)}<button type="submit">Place order</button></form>`),
      // The page behind a sheet is held where it is.
      dialog({ open: "document.body.style.cssText='position:fixed;top:'+(-scrollY)+'px';d.showModal()", close: "d.addEventListener('close',()=>{const y=-parseInt(document.body.style.top)||0;document.body.style.cssText='';scrollTo({top:y,behavior:'instant'})});d.addEventListener('click',(event)=>{if(event.target===d)d.close()});" }),
    ],
  },
  "buy-out-of-reach": {
    bad: [{ row: { page: "page" }, html: product({ above: filler(16), below: ADD(), after: "" }) }],
    good: [{ row: { page: "page" }, html: product({ below: ADD(), after: "" }) }, { row: { page: "page" }, html: product({ above: `<div style="height:900px"></div>`, below: `<div data-buy-part="actions" style="position:sticky;bottom:0;background:#fff"><button type="button" data-sx-buy="add" onclick="this.textContent+='.'">Add to cart</button></div>`, after: "" }).replace("<main>", `<main style="display:flow-root">`) }],
  },
  "counted-twice": { bad: [page(`<h1>Tee</h1>${ADD(cart("Date.now()"))}`)], good: [page(`<h1>Tee</h1>${ADD(cart("'tee'"))}`)] },
  "contradiction": {
    bad: [
      { row: { page: "page" }, html: product({ choose: "price.textContent='৳2,900';", below: bar("Add to cart"), after: filler(14) }) },
      product({ below: bar("Choose options"), after: "" }),
      page(`<h1>Tee</h1><p data-sx-buy="price">৳1,960</p><del data-sx-buy="regular-price">৳2,450</del><span data-sx-buy="discount">-35%</span>`),
      page(`<h1>Tee</h1><ul style="padding:0"><li data-gallery-photo="b" data-current data-at="2/2"><img class="photo" alt="" src="/media/b.svg"></li></ul><button type="button" data-gallery-thumbnail value="a" aria-current="true" aria-label="Photo 1" onclick="this.style.color='#555'">1</button>`),
    ],
    good: [
      page(`<h1>Tee</h1><p data-sx-buy="price">৳1,960</p><del data-sx-buy="regular-price">৳2,450</del><span data-sx-buy="discount">-20%</span>`),
      page(`<h1>Tee</h1><ul style="padding:0"><li data-gallery-photo="b" data-current data-at="2/2"><img class="photo" alt="" src="/media/b.svg"></li></ul><button type="button" data-gallery-thumbnail value="a" aria-label="Photo 1" onclick="this.style.color='#555'">1</button><button type="button" data-gallery-thumbnail value="b" aria-current="true" aria-label="Photo 2" onclick="this.style.color='#555'">2</button>`),
      page(`<h1>টি</h1><p data-sx-buy="price">৳১,৯৬০</p><del data-sx-buy="regular-price">৳২,৪৫০</del><span data-sx-buy="discount">-২০%</span>`),
    ],
  },
  "not-chosen": {
    bad: [product({ mark: "each.title=String(each===button)", choose: "price.textContent='৳2,4'+(50+buttons.indexOf(button));" }), product({ mark: "if(each===button)each.setAttribute('aria-pressed','true')" }),
      page(`<h1>Sizes</h1><label for="q">Name</label> <input id="q" name="name" onkeyup="this.value=''">`)],
    good: [product(), page(`<h1>Sizes</h1><label><input type="radio" name="s" checked> Small</label><br><label><input type="radio" name="s"> Large</label>`), page(`<h1>You</h1><label for="q">Name</label> <input id="q" name="name">`)],
  },
  "forgotten": {
    bad: [{ row: { page: "product" }, html: product() }],
    good: [{ row: { page: "product" }, html: product({ choose: "history.replaceState(null,'','?colour='+button.dataset.optionValue);", after: `<script>const was=new URLSearchParams(location.search).get('colour');if(was)for(const each of document.querySelectorAll('[data-sx-buy="option"]'))each.setAttribute('aria-pressed',String(each.dataset.optionValue===was))</script>` }) }],
  },
  "script-error": { bad: [button("out.textContent='38 in';missing.size()"), button("out.textContent='38 in'+n;console.error('The size chart could not be read.')")], good: [button("out.textContent='38 in'+n;console.info('shown')")] },
  "control-covered": {
    bad: [page(`<h1>Sizes</h1><div style="position:relative"><button type="button" onclick="this.textContent='Shown'">Size chart</button><div style="position:absolute;inset:0;background:#fff8">Free delivery</div></div>`)],
    good: [page(`<h1>Sizes</h1><div style="position:relative"><button type="button" onclick="this.textContent='Shown'+Date.now()">Size chart</button><div style="position:absolute;inset:0;pointer-events:none">New</div></div>`),
      // The whole card is its product's link, and so is its name.
      page(`<h1>Sarees</h1><article style="position:relative;height:200px"><h2><a href="/p" style="display:block;padding:12px 0">Jamdani</a></h2><a href="/p" aria-label="Jamdani" style="position:absolute;inset:0"></a></article>`)],
  },
  "answer-hidden": {
    bad: [page(`<h1>Your details</h1><form novalidate onsubmit="event.preventDefault();n.setAttribute('aria-invalid','true');e.hidden=false"><label for="n">Name</label><input id="n" name="name"><p id="e" role="alert" hidden>Enter your name.</p>${filler(14)}<button type="submit">Place order</button></form>`)],
    good: [page(`<h1>Your details</h1><form novalidate onsubmit="event.preventDefault();e.hidden=false">${filler(14)}<button type="submit">Place order</button><p id="e" role="alert" hidden>Enter your name above.</p></form>`)],
  },
  // The cart's drawer once lost the class that holds it to the screen: the page went dim, and it opened 3,200 px down.
  "opens-out-of-sight": {
    bad: [
      page(`<h1>Shop</h1><button type="button" onclick="s.hidden=false;d.hidden=false">Cart</button>${filler(40)}<div id="s" hidden style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div><div id="d" hidden role="dialog" aria-label="Cart" style="background:#fff;height:300px"><h2>Cart</h2><button type="button">Close</button></div>`),
      page(`<h1>Shop</h1><button type="button" onclick="s.hidden=false">Cart</button>${filler(8)}<div id="s" hidden style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div>`),
      dialog({ open: "setTimeout(()=>d.showModal(),700)" }),
    ],
    good: [dialog()],
  },
  "refusal-unclear": { bad: [form("")], good: [form("n.focus()")] },
  "sold-out-silent": {
    bad: [soldOut("")],
    good: [soldOut("const add=document.querySelector('[data-sx-buy=add]'),out=button.dataset.optionAvailability==='sold_out';add.disabled=out;add.textContent=out?'Sold out':'Add to cart';")],
  },
  "button-changes": {
    bad: [product({ choose: "document.querySelector('[data-sx-buy=add]').style.width=button.dataset.optionValue==='Black'?'200px':'150px';", below: ADD() }), product({ choose: "document.querySelector('[data-sx-buy=buy]').style.display=button.dataset.optionValue==='Black'?'':'none';", below: `${ADD()}<button type="button" data-sx-buy="buy" onclick="this.textContent+='.'">Buy now</button>` })],
    good: [product({ choose: "document.querySelector('[data-sx-buy=add]').textContent=button.dataset.optionValue==='Black'?'Add to cart':'Choose a size';", below: ADD() })],
  },
  "control-moved": {
    bad: [page(`<h1>Sizes</h1><p id="top" hidden>Saved to your list. Sign in to keep it on every device you use to shop here.</p><button type="button" id="b" onclick="document.getElementById('top').hidden=!document.getElementById('top').hidden">Save</button>${filler(2)}`)],
    good: [page(`<h1>Sizes</h1><button type="button" id="b" onclick="document.getElementById('after').hidden=!document.getElementById('after').hidden">Save</button><p id="after" hidden>Saved to your list.</p>${filler(2)}`),
      // A finger's feedback: it shrinks in place.
      page(`<style>#b:active{transform:scale(.96)}</style><h1>Sizes</h1><button type="button" id="b" onclick="out.textContent+='.'">Save</button><p id="out">Saved</p>`)],
  },
  "photo-blinks": {
    bad: [product({ choose: "photo.style.visibility='hidden';photo.style.opacity=0;setTimeout(()=>{photo.src=button.dataset.optionValue==='Black'?'/media/black.svg':'/media/maroon.svg';photo.style.visibility='';photo.style.opacity=1},220);" })],
    good: [product({ choose: "const next=new Image();next.src=button.dataset.optionValue==='Black'?'/media/black.svg':'/media/maroon.svg';next.decode().then(()=>{photo.src=next.src});" })],
  },
  "content-blinks": {
    bad: [page(`<h1>Sarees</h1><button type="button" id="b">Newest first</button><div id="list">${filler(4)}</div><script>b.addEventListener("click",()=>{const was=list.innerHTML;list.innerHTML='';b.setAttribute('data-on','');setTimeout(()=>{list.innerHTML=was},200)})</script>`)],
    good: [page(`<h1>Sarees</h1><button type="button" id="b">Newest first</button><div id="list">${filler(4)}</div><script>b.addEventListener("click",()=>{list.style.opacity=.6;setTimeout(()=>{list.innerHTML=list.innerHTML;list.style.opacity=1},200)})</script>`)],
  },
  "page-shifts": {
    bad: [product({ choose: "note.hidden=button.dataset.optionValue==='Black';" })],
    good: [product({ choose: "note.style.visibility=button.dataset.optionValue==='Black'?'hidden':'visible';", after: `${filler(8)}<script>note.hidden=false;note.style.visibility='hidden'</script>` }),
      // A choice that asks one more question opens it under itself.
      page(`<h1>Gift</h1><label><input type="radio" name="g" checked onchange="w.hidden=true"> For me</label><br><label><input type="radio" name="g" onchange="w.hidden=false"> A gift</label><p id="w" hidden><label>Card <input name="card"></label></p>${filler(3)}`)],
  },
  "late-shift": {
    bad: [button("out.textContent='38 in'+n;setTimeout(()=>{out.style.marginBottom=30*n+'px'},570)")],
    good: [button("out.textContent='38 in'+n;out.style.marginBottom=6*n+'px'")],
  },
  "comes-uninvited": {
    bad: [page(`<h1>Shop</h1><p id="top" hidden>Free delivery this week.</p>${filler(4)}<script>setTimeout(()=>{document.getElementById("top").hidden=false},1500)</script>`), page(`<h1>Shop</h1>${filler(4)}<dialog id="d"><h2>Join our list</h2><button type="button" onclick="d.close()">Close</button></dialog><script>setTimeout(()=>d.showModal(),1500)</script>`)],
    good: [page(`<h1>Shop</h1><p id="left">09:59</p>${filler(4)}<script>setInterval(()=>{left.textContent=String(Date.now()).slice(-6,-1)},100)</script>`)],
  },
  // Busy in name only is no answer; a tint over the button is one (the foundation's `press`).
  "slow-answer": { bad: [button("setTimeout(()=>{out.textContent='38 in'+n},240)"), button("b.setAttribute('aria-busy','true');setTimeout(()=>{b.removeAttribute('aria-busy');out.textContent='38 in'+n},240)")], good: [button("b.setAttribute('aria-busy','true');setTimeout(()=>{b.removeAttribute('aria-busy');out.textContent='38 in'+n},240)", `Show the size chart<style>#b{background-image:linear-gradient(color-mix(in srgb,currentColor var(--press-tint,0%),transparent) 0 0)}#b[aria-busy]{--press-tint:10%}</style>`), button("out.textContent='38 in'+n"), button("b.setAttribute('aria-busy','true');setTimeout(()=>{b.removeAttribute('aria-busy');out.textContent='38 in'+n},240)", `Show the size chart<style>#b[aria-busy]::after{content:"";display:inline-block;width:16px;height:16px;border:2px solid;border-radius:8px}</style>`)] },
  "slow-done": { bad: [button("b.textContent='Loading';setTimeout(()=>{out.textContent='38 in'+n},560)")], good: [button("b.textContent='Loading';setTimeout(()=>{out.textContent='38 in'+n},120)")] },
  "swipe-ignored": {
    bad: [page(`<h1>Photos</h1><div style="overflow-x:auto;white-space:nowrap;touch-action:pan-y" class="strip">${"<span style='display:inline-block;width:200px;height:120px'>Loom</span>".repeat(6)}</div>`)],
    good: [page(`<h1>Photos</h1><div style="overflow-x:auto;white-space:nowrap" class="strip">${"<span style='display:inline-block;width:200px;height:120px'>Loom</span>".repeat(6)}</div>`)],
  },
  "row-ends-flush": { bad: [row(328, 104), row(340, 104)], good: [row(300, 104), row(328, 328)] },
  "strip-misleads": {
    bad: [strip("wait=setTimeout(()=>{show(button);rail.scrollTop+=180},40)"), strip("show(button)")],
    good: [strip("wait=setTimeout(()=>{show(button)},40)"), strip("")],
  },
  "zoom-uninvited": { bad: [zoom("layer.style.opacity=1")], good: [zoom("wait=setTimeout(()=>{layer.style.opacity=1},120)")] },
  "motion-despite": { bad: [grows("")], good: [grows("@media (prefers-reduced-motion: reduce){#more{transition:none}}"),
    // It takes no press for a moment: nobody sees that.
    grows("@keyframes held{from,to{pointer-events:none}}#more{transition:none}[aria-pressed=true]+#more{animation:held .4s}")] },
  "outside-ignored": {
    bad: [dialog({ close: "" })],
    good: [dialog(),
      // What it suggests comes in once it is open, and there is less room beside it.
      dialog({ tag: `style="inset:auto 0 0;margin:0;max-width:none;width:100%;box-sizing:border-box"`, open: "d.showModal();setTimeout(()=>{more.hidden=false},700)", body: `<h2>Cart</h2><div id="more" hidden style="height:340px">You may also like</div><button type="button" onclick="d.close()">Close</button>` })],
  },
  "rest-moves-badly": {
    bad: [resting("strip.scrollLeft+=70", 60), resting("strip.scrollLeft+=4", 16, "/* never stops */"), resting("strip.scrollLeft+=4", 16, "clearInterval(run)", "")],
    good: [resting("strip.scrollLeft+=4", 16)],
  },
  "rest-only": {
    bad: [{ touch: false, html: menu(`<a href="/w">Women</a>`) }],
    good: [{ touch: false, html: menu(`<a href="/w">Women</a><button type="button" aria-expanded="false" aria-label="Women menu" onclick="const open=this.getAttribute('aria-expanded')==='true';this.setAttribute('aria-expanded',String(!open));this.nextElementSibling.style.cssText=open?'':'visibility:visible'">+</button>`) }],
  },
  "focus-astray": {
    bad: [dialog({ open: "d.hidden=false", tag: "hidden role=dialog aria-modal=true open style='position:fixed;inset:40px 20px auto'", body: `<h2>Size chart</h2><button type="button" onclick="d.hidden=true">Close</button>`, close: "addEventListener('keydown',(event)=>{if(event.key==='Escape')d.hidden=true});" }),
      page(`<h1>Sarees</h1>${"<p style='margin:0'><a href='/p' style='display:block;height:60px'>Jamdani</a></p>".repeat(30)}<div style="position:fixed;inset:auto 0 0;height:200px;background:#fff">Free delivery</div>`)],
    good: [dialog(), page(`<style>html{scroll-padding-bottom:210px}</style><h1>Sarees</h1>${"<p style='margin:0'><a href='/p' style='display:block;height:60px'>Jamdani</a></p>".repeat(8)}<p style="height:240px"></p>`)],
  },
  "escape-ignored": { bad: [dialog({ close: "d.addEventListener('cancel',(event)=>event.preventDefault());d.addEventListener('keydown',(event)=>{if(event.key==='Escape')event.preventDefault()});" })], good: [dialog()] },
  "said-twice": {
    bad: [product({ below: `<button type="button" data-sx-buy="add" onclick="this.textContent='Added '+Math.random()">Add to cart</button>${bar("Add to cart")}`, after: "" })],
    good: [product({ above: `<div style="height:900px"></div>`, below: `<button type="button" data-sx-buy="add" onclick="this.textContent='Added '+Math.random()">Add to cart</button><div style="height:900px"></div><style>[data-sticky-buy]{display:none!important}</style>${bar("Add to cart")}` })],
  },
  "menu-hasty": {
    bad: [{ touch: false, html: menu(`<a href="/w">Women</a><button type="button" aria-expanded="false" aria-label="Women menu">+</button>`, "") }],
    good: [{ touch: false, html: slowMenu }],
  },
  "search-no-button": {
    bad: [page(`<h1>Shop</h1><form role="search" onsubmit="return false"><input type="search" name="q" aria-label="Search" style="width:300px"></form>`)],
    good: [page(`<h1>Shop</h1><form role="search" onsubmit="event.preventDefault();o.textContent='No sarees'"><input type="search" name="q" aria-label="Search" style="width:260px"><button type="submit" aria-label="Search" style="width:48px;height:48px">Go</button></form><p id="o">All goods</p>`), { touch: false, html: page(`<h1>Shop</h1><form role="search" onsubmit="return false"><input type="search" name="q" aria-label="Search"></form>`) }],
  },
  "sizes-in-list": {
    bad: [page(`<h1>Shoe</h1><select aria-label="Size" data-sx-buy="option-select" data-option-definition-id="size"><option>40</option><option>41</option></select>`)],
    good: [page(`<h1>Shoe</h1><select aria-label="Edition" data-sx-buy="option-select" data-option-definition-id="edition"><option>First</option><option>Second</option></select>`)],
  },
  "best-case-day": { bad: [page(`<h1>Tee</h1><p>Get it on 2 January</p>`), page(`<h1>Tee</h1><p>Arrives tomorrow</p>`)], good: [page(`<h1>Tee</h1><p>Get it 2 to 4 January</p><p>Ready on 12 January</p>`)] },
  "label-moves": {
    bad: [page(`<style>div{position:relative}label{position:absolute;left:14px;top:11px;transition:none}input:focus+label{top:-14px;font-size:14px}</style><h1>You</h1><div><input id="n" name="name"><label for="n">Name</label></div>`)],
    good: [page(`<h1>You</h1><div style="border:1px solid #7f8a83;height:56px;padding:4px 12px;border-radius:6px"><label for="n" style="display:block;font-size:14px;line-height:18px">Name</label><input id="n" name="name" style="border:0;height:24px;padding:0;width:280px"></div>`)],
  },
  "field-size": {
    bad: [{ row: { page: "sample-checkout" }, html: page(`<h1>You</h1><form onsubmit="return false"><label for="n">Address</label><input id="n" name="address"></form>`) }],
    good: [{ row: { page: "sample-checkout" }, html: page(`<h1>You</h1><form onsubmit="return false"><div style="border:1px solid #7f8a83;height:56px;padding:4px 12px;border-radius:6px"><label for="n" style="display:block;font-size:14px;line-height:18px">Address</label><input id="n" name="address" style="border:0;height:24px;padding:0;width:280px"></div></form>`) }],
  },
  "dots-not-number": {
    bad: [{ row: { page: "journal" }, html: page(`<h1>Tee</h1><fieldset data-sx-buy="option-group"></fieldset><fieldset data-sx-buy="option-group" style="height:20px">.</fieldset><p><span data-gallery-dot>.</span> <span data-gallery-dot>.</span></p>`) }],
    good: [{ row: { page: "journal" }, html: page(`<h1>Tee</h1><fieldset data-sx-buy="option-group" style="height:20px">.</fieldset><p>1/8</p>`) }],
  },
  "colours-hidden": {
    bad: [colours(12, { row_: "overflow-x:auto" }), colours(12, { wide: 100 }), colours(20), colours(20, { row_: "overflow-x:auto" }), colours(20, { wide: 80, words: true })],
    good: [colours(12, { wide: 44 }), colours(11, { wide: 80, words: true }), colours(20, { wide: 56, row_: "overflow-x:auto", label: "Colour: 1 · 20 colours" })],
  },
  "two-bars": {
    bad: [{ row: { page: "page" }, html: product({ below: `${ADD()}${filler(3)}`, after: `<nav style="position:fixed;inset:auto 0 0;height:48px;background:#fff"><a href="/a">Home</a></nav><div style="position:fixed;inset:auto 0 48px;height:56px;background:#eee"><button type="button" onclick="this.textContent+='.'">Ask us</button></div>` }) }],
    good: [{ row: { page: "page" }, html: product({ below: `${ADD()}${filler(3)}`, after: `<nav style="position:fixed;inset:auto 0 0;height:48px;background:#fff"><button type="button" onclick="this.style.color=this.style.color?'':'#444'">Home</button></nav>` }) }],
  },
  "quiet-outlined": { bad: [two("background:#18201c;border:0;color:#fff").replace("background:#eee;border:0", "background:transparent")], good: [two("background:#18201c;border:0;color:#fff")] },
  "cart-form-place": { bad: [cartPage(3, 1, true), cartPage(2, 2, false), cartPage(4, 4, true)], good: [cartPage(3, 3, true), cartPage(4, 4, false), { ...cartPage(4, 4, true), touch: false },
    // A shop that does not deliver yet: its form stands there, without an address.
    { ...cartPage(1, 1, true), html: cartPage(1, 1, true).html.replace(/name="[^"]*ddress[^"]*"/, 'name="customerPhone" autocomplete="tel"') }] },
  "dead-minus": { bad: [cartPage(1, 1, true, "Less")], good: [cartPage(1, 1, true)] },
  "facts-differ": { bad: [list(facts(["ram", "screen"]) + facts(["ram"])), list(facts(["ram", "screen"]) + facts(["screen", "ram"]))], good: [list(facts(["ram", "screen"]) + facts(["ram", "screen"]))] },
  "chips-name-filters": { bad: [list(`<p><button type="button" data-catalog-aspect onclick="this.textContent+='.'">Brand</button></p>${filters(["Price", "Brand"])}`)], good: [list(`<p><button type="button" data-catalog-aspect onclick="this.textContent+='.'">Samsung</button></p>${filters(["Price", "Brand"])}`)] },
  "filters-order": { bad: [list(filters(["Fabric", "Price"])), list(`<select name="sort" aria-label="Sort"><option>New</option><option>Biggest discount</option></select>`)], good: [list(filters(["Price", "Brand", "Fabric"]))] },
  "goods-loading": {
    bad: [shelf(20, `<button type="button" onclick="add()">Show 24 more</button>`), shelf(24, ""), shelf(24, `<button type="button" onclick="add()">Show 24 more</button>`, `let once;addEventListener("scroll",()=>{if(!once&&scrollY+innerHeight>document.documentElement.scrollHeight-300){once=1;add()}})`)],
    good: [shelf(24, `<button type="button" onclick="add();history.replaceState(null,'','?more='+goods.children.length)">Show 24 more</button>`, "const was=new URLSearchParams(location.search).get('more');if(was)while(goods.children.length<was)add();"),
      // Five goods are all there are, and a voice hears the number in a sentence; nothing found, and what others buy.
      shelf(5, `<p data-catalog-count="5"><span aria-hidden="true">5</span></p>`), shelf(8, `<div data-catalog-empty-state><p>Nothing found.</p></div>`)],
  },
  "missing-not-marked": { bad: [twoFields("a.setAttribute('aria-invalid','true');e.hidden=false;a.focus()")], good: [twoFields("for(const each of [a,b])if(!each.value)each.setAttribute('aria-invalid','true');e.hidden=false;a.focus()"),
    // A question that has its answer misses nothing, though its other answers are not chosen.
    twoFields("for(const each of [a,b])if(!each.value)each.setAttribute('aria-invalid','true');e.hidden=false;a.focus()").replace("<p><button", `<label><input type="radio" name="c" value="g" required checked>Green</label><label><input type="radio" name="c" value="m" required>Maroon</label><p><button`)] },
  "reading-size": { bad: [reading("width:680px;font-size:16px")], good: [reading("width:560px;font-size:18px")] },
  "parts-differ": {
    bad: [{ row: { page: "product" }, html: page(`<h1>Tee</h1>${part("Details")}<section data-product-module><h2>Reviews</h2></section>`) }, { row: { page: "product" }, html: page(`<h1>Tee</h1>${part("Details")}${part("Size", "height:64px")}`) }],
    good: [{ row: { page: "product" }, html: page(`<h1>Tee</h1>${part("Details")}${part("Size and fit")}<section class="product-shelf" data-product-module><h2>More like this</h2></section>`) }],
  },
  "card-forgets": {
    bad: [page(`<h1>Shop</h1><ul><li>Tee <button type="button" onclick="${cart("'tee'").replace(/this\.textContent=.*$/, "this.textContent='Added'")}">Add</button></li></ul>`)],
    good: [page(`<h1>Shop</h1><ul><li>Tee <button type="button" onclick="${cart("'tee'").replace(/this\.textContent=.*$/, "this.textContent=cart.items[at].quantity")}">Add</button></li></ul>`),
      // A line of the cart is no card: its number stands between its buttons.
      page(`<h1>Cart</h1><ul><li data-part="line">Tee <span>1</span> <button type="button" aria-label="More" onclick="${cart("'tee'").replace(/this\.textContent=.*$/, "this.previousElementSibling.textContent=cart.items[at].quantity+1")}">+</button></li></ul>`)],
  },
  "stars-without-number": { bad: [page(`<h1>Tee</h1><p><span role="img" aria-label="4.6 out of 5">*****</span></p>`)], good: [page(`<h1>Tee</h1><p>4.6 <span role="img" aria-label="4.6 out of 5">*****</span></p>`)] },
  "payment-first": {
    bad: [{ row: { page: "cart" }, html: page(`<h1>Pay</h1><label><input type="radio" name="payment"> Cash</label><br><label><input type="radio" name="payment" checked> Card</label>`) }],
    good: [{ row: { page: "cart" }, html: page(`<h1>Pay</h1><label><input type="radio" name="payment" checked> Cash</label><br><label><input type="radio" name="payment"> Card</label>`) }],
  },
  "photo-in-box": {
    bad: [lying("background:#f2f2f2", "mix-blend-mode:multiply"), lying("background:#fff", "mix-blend-mode:normal"), lying("background:#262626", "mix-blend-mode:normal")],
    good: [lying("background:#f2f2f2", "mix-blend-mode:darken"), lying("background:#f2f2f2", "mix-blend-mode:multiply;filter:brightness(1.06)")],
  },
  "small-text": {
    bad: [page(`<h1>Tee</h1><p style="font-size:13px">Cash on delivery</p>`), page(`<h1>Tee</h1><div style="position:relative"><img class="photo" alt="" src="/media/a.svg"><span style="position:absolute;left:8px;top:8px;font-size:11px;background:#fff">New</span></div>`)],
    good: [page(`<h1>Tee</h1><p style="font-size:14px">Cash on delivery</p><div style="position:relative"><img class="photo" alt="" src="/media/a.svg"><span style="position:absolute;left:8px;top:8px;font-size:12px;background:#fff">New</span></div>`)],
  },
  "no-name": { bad: [page(`<h1>Tee</h1><button type="button" onclick="this.style.background='#eee'"><svg width="20" height="20"><path d="M0 0h20v20z"/></svg></button>`)], good: [page(`<h1>Tee</h1><button type="button" aria-label="Close" onclick="this.style.background=this.style.background?'':'#eee'"><svg width="20" height="20"><path d="M0 0h20v20z"/></svg></button>`)] },
  "field-zooms": { bad: [page(`<h1>You</h1><label for="q">Name</label> <input id="q" name="name" style="font-size:14px">`)], good: [page(`<h1>You</h1><label for="q">Name</label> <input id="q" name="name">`), { touch: false, html: page(`<h1>You</h1><label for="q">Name</label> <input id="q" name="name" style="font-size:14px">`) }] },
};

/** Uses every known page; returns what a rule missed or reported wrongly, and how many pages it used. */
export async function usePressCases(browser, only = []) {
  const wrong = Object.keys(PRESS_RULES).filter((rule) => !PRESS_CASES[rule]).map((rule) => `${rule}: no known-bad page`);
  const cases = Object.entries(PRESS_CASES).filter(([rule]) => only.length === 0 || only.includes(rule))
    .flatMap(([rule, { bad, good }]) => [[true, bad], [false, good]].flatMap(([expected, pages]) => pages.map((drawing, index) => ({ rule, expected, index, ...(typeof drawing === "string" ? { html: drawing } : drawing) }))));
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let next = cases.shift(); next; next = cases.shift()) {
      const { rule, expected, index, html, touch = true, row = { page: "page" } } = next;
      const context = await browser.newContext(touch ? { viewport: { width: 390, height: 740 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } });
      await context.route("http://known.test/**", async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.startsWith("/media/")) {
          await new Promise((done) => setTimeout(done, 60));
          return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"><rect width="320" height="320" fill="${pathname.includes("maroon") ? "#7a1f2b" : "#15151a"}"/><circle cx="160" cy="160" r="90" fill="#eee"/></svg>` });
        }
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: pathname === "/" ? html : page("<h1>Another page</h1>") });
      });
      const shop = await context.newPage();
      await installOn(shop);
      try {
        await shop.goto("http://known.test/");
        const visitor = await buyer(shop, { touch, row });
        await visitor.usePage();
        const rules = new Set(visitor.found.map((finding) => finding.rule));
        const said = visitor.found.map((finding) => `${finding.rule} (${finding.message})`).join("; ");
        if (rules.has(rule) !== expected) wrong.push(`${rule}: ${expected ? "missed its bad page" : "reports its good page"} ${index + 1}${said ? `: ${said}` : ""}`);
        // A good page is good by every rule.
        else if (!expected && rules.size > 0) wrong.push(`${rule}: its good page ${index + 1} is reported by ${said}`);
      } catch (error) { wrong.push(`${rule}: its ${expected ? "bad" : "good"} page ${index + 1} could not be used: ${String(error.message).split("\n")[0]}`); }
      await context.close();
    }
  }));
  return wrong.sort();
}

import { SKIN_CHOOSE_CONTROL } from "@/components/product/lib/buy-form";
import { STALE_ASSET_EVENT } from "@/scripts/browser-events";

/**
 * The two classic scripts every page runs inline after its visible HTML and
 * before the deferred modules (Layout.astro), written compactly because they
 * repeat in every cached HTML response. inline-boot-scripts.test.ts runs both.
 *
 * AD_CLICK_ID_SCRIPT: outside a theme preview, a valid ad-click id in the URL
 * (fbclid as Meta's `_fbc` "fb.1.<ms>.<id>"; gclid, gbraid, wbraid, msclkid,
 * ttclid as `scalius_<name>`) is kept 90 days in a first-party cookie and in
 * session storage. Ids are trimmed and must match
 * [A-Za-z0-9._~-]{1,512}.
 *
 * It keeps where the visit came from the same way, in `scalius_src`
 * (`@scalius/shared/order-visit` reads it): a link with a click id or utm
 * parameters as `[utm_source, utm_medium, utm_campaign, click id name,
 * referrer host]`, which the last such link replaces; else another site's
 * host alone, on a tab's first visit (a return from a payment or sign-in page
 * is none), never over the former.
 *
 * Under the consent banner (components/consent) both are advertising
 * storage: until marketing is granted they stay in memory only
 * (`window.__scaliusClickIds`), and the banner writes them on consent. A page
 * of a market that asks first, with no banner to ask, has no such script
 * (Layout.astro).
 */
export const AD_CLICK_ID_SCRIPT =
  'if(document.documentElement.dataset.themePreview!=="true")try{' +
  'const q=new URLSearchParams(location.search),' +
  's="; path=/; max-age=7776000; SameSite=Lax"+(location.protocol==="https:"?"; Secure":""),' +
  'r=n=>{const v=(q.get(n)||"").trim();return/^[A-Za-z0-9._~-]{1,512}$/.test(v)?v:""},' +
  'p=(c,k,v)=>{const g=window.__scaliusConsent;if(g&&g.marketing!==true){(window.__scaliusClickIds||(window.__scaliusClickIds={}))[c]=v;return}document.cookie=c+"="+encodeURIComponent(v)+s;try{sessionStorage.setItem(k,v)}catch{}},' +
  'f=r("fbclid");' +
  'let k=f?"fbclid":"",h="";' +
  'f&&p("_fbc","scalius_fbc","fb.1."+Date.now()+"."+f);' +
  'for(const n of["gclid","gbraid","wbraid","msclkid","ttclid"]){const v=r(n);v&&p("scalius_"+(k=n),"scalius_"+n,v)}' +
  'const d="scalius_src",u=["source","medium","campaign"].map(n=>(q.get("utm_"+n)||"").slice(0,100));' +
  'try{h=new URL(document.referrer).hostname}catch{}' +
  'k||u.join("")?p(d,d,JSON.stringify([...u,k,h])):h&&h!==location.hostname&&!sessionStorage.getItem(d)&&!/scalius_src=%5B/.test(document.cookie)&&p(d,d,h)' +
  '}catch(e){console.warn("Could not process ad click id:",e)}';

/**
 * STALE_ASSET_RECOVERY_SCRIPT: a page cached before a deploy names build
 * files that no longer exist. A failed /_astro/ script or stylesheet, or a
 * failed dynamic import of one that names it, reloads the page once (at
 * most every 30 s, `_ar` in session storage). Safari names no file
 * ("Importing a module script failed."), which an app island's own import
 * may say too, so it is never matched: the store's own lazy scripts report
 * their failure with STALE_ASSET_EVENT instead, and only when a reload
 * loses nothing the buyer typed (product-controller.ts). It stays inline:
 * as a build file it would be the stale asset itself. It also marks a photo
 * that did not load (`data-failed`), before or after it ran, and gives its
 * frame the first letter of what it shows (`data-letter`), as a product
 * without a photo has: a frame is never empty. A small photo without words of
 * its own takes the letter of the photo or the title it belongs to.
 */
export const STALE_ASSET_RECOVERY_SCRIPT =
  '(()=>{const f=t=>{t.dataset.failed="";const b=t.closest(".photo-table");if(!b)return;const h=b.closest("article,li,header,[data-product-gallery]"),q=h&&h.querySelector("img[alt]:not([alt=\\"\\"])");' +
  'const n=(t.alt||q&&q.alt||(h?h.textContent:"")||"").trim();if(n)b.dataset.letter=[...n][0].toUpperCase()};addEventListener("error",e=>{e.target instanceof HTMLImageElement&&f(e.target)},!0);' +
  'for(const t of document.querySelectorAll("img"))t.complete&&!t.naturalWidth&&t.currentSrc&&f(t);' +
  'const r=sessionStorage.getItem("_ar");if(r&&Date.now()-parseInt(r,10)<3e4)return;' +
  'const g=()=>{sessionStorage.setItem("_ar",Date.now().toString());location.reload()};' +
  'addEventListener("error",e=>{const t=e.target,s=t instanceof HTMLScriptElement;' +
  'if(!s&&!(t instanceof HTMLLinkElement))return;const u=s?t.src:t.href;' +
  'if(u.indexOf("/_astro/")>-1){console.warn("[StaleAsset] 404:",u);g()}},!0);' +
  `addEventListener("${STALE_ASSET_EVENT}",()=>{console.warn("[StaleAsset] Import failed");g()});` +
  'addEventListener("unhandledrejection",e=>{const m=e.reason&&e.reason.message;' +
  'if(m&&m.indexOf("dynamically imported")>-1&&m.indexOf("/_astro/")>-1){console.warn("[StaleAsset] Import failed");g()}})})();';

/**
 * VARIANT_PREPAINT_SCRIPT: a product page is one cached page whatever its
 * `?variant=<sku id>` or `?choose=<value>` says (feed rows, shared links, a
 * colour the buyer searched for). Run by the buy box
 * (ProductSummary.astro) before its first paint, it marks the document
 * `data-variant-pending` when the URL names a choice, so the opening choice's
 * price, stock and option states never paint; product-controller.ts selects
 * it and clears the mark. It clears itself after 3 s if the
 * controller never runs.
 */
export const VARIANT_PREPAINT_SCRIPT =
  '(()=>{try{const q=new URLSearchParams(location.search);if(!q.get("variant")&&!q.get("choose"))return;' +
  'const d=document.documentElement;d.dataset.variantPending="";' +
  'setTimeout(()=>{delete d.dataset.variantPending},3e3)}catch{}})();';

/**
 * SKIN_CHOICE_PREPAINT_SCRIPT: the host draws a product_main skin's choice
 * controls (`chooseVariant`) with the SKU the page opens on chosen. Run right
 * after the skin's markup (lib/extensions/purchase-controls.ts), it moves
 * that mark to the SKU a `?variant=<sku id>` link names before the first
 * paint, as VARIANT_PREPAINT_SCRIPT holds the form's own parts;
 * product-controller.ts then keeps it current.
 */
export const SKIN_CHOICE_PREPAINT_SCRIPT =
  '(()=>{try{const v=new URLSearchParams(location.search).get("variant");if(!v)return;' +
  `for(const e of document.querySelectorAll("${SKIN_CHOOSE_CONTROL}")){const s=e.dataset.chooseVariant===v;` +
  'e.dataset.state=s?"selected":"unselected";if(e.tagName==="BUTTON")e.setAttribute("aria-pressed",String(s));' +
  'else if(s)e.setAttribute("aria-current","true");else e.removeAttribute("aria-current")}}catch{}})();';

// The other inline scripts the storefront's pages and components run as they
// are parsed. Each is constant code (lib/inline-script-policy.ts puts its hash
// in every page's policy); a value it needs rides on its own element's
// attributes or in a JSON block beside it, never in its code.

/**
 * The account's links stand in one row, before they paint: where it runs past the screen, the last link in sight is cut
 * through its middle (the gaps take up the difference), so a buyer sees that there is more, and the current one is in view.
 */
export const ACCOUNT_NAV_SCRIPT = `(() => {
  const row = document.querySelector("[data-account-nav]");
  const fit = () => {
  row.style.columnGap = "";
  if (row.scrollWidth <= row.clientWidth) return;
  const box = row.getBoundingClientRect();
  const from = (each) => { const at = each.getBoundingClientRect(); return row.matches(":dir(rtl)") ? box.right - at.right : at.left - box.left; };
  const middle = (each) => from(each) + each.offsetWidth / 2;
  const links = [...row.children];
  const cut = links.findLastIndex((each) => middle(each) <= row.clientWidth);
  if (cut > 0) row.style.columnGap = (row.clientWidth - middle(links[cut])) / cut + "px";
  const current = row.querySelector('[aria-current="page"]')?.getBoundingClientRect();
  if (current && (current.left < box.left || current.right > box.right)) row.scrollLeft += current.left + current.width / 2 - box.left - box.width / 2;
  };
  if (!row) return;
  fit();
  // The words take their own width once their font is here, and another room when the phone is turned.
  document.fonts?.ready.then(fit);
  window.addEventListener("resize", fit, { passive: true });
})();`;

/**
 * The names that fit whole stand in a computer's header, for the eye and for the keyboard; the others keep their place
 * in the one line, unseen. (Without this script they fall into a second line, which is not drawn.) Measured again before
 * the same frame is drawn whenever a name takes another width, as it does when its letters arrive. A name that fell into
 * the second line then would count as a jump across the whole screen, for everything that moves with it by a pixel.
 * Stands right after its row.
 */
export const NAMES_ROW_SCRIPT = `((row) => {
  const names = [...row.children];
  row.style.flexWrap = "nowrap";
  const sizes = new ResizeObserver(() => {
    const box = row.getBoundingClientRect();
    for (const name of names) {
      const { left, right } = name.getBoundingClientRect();
      name.style.visibility = left < box.left - 1 || right > box.right + 1 ? "hidden" : "";
    }
  });
  for (const each of [row, ...names]) sizes.observe(each);
})(document.currentScript.previousElementSibling)`;

/**
 * A row of chips that runs past the screen shows that it does: where it would end with a whole one, the gaps give or
 * take the little it needs to cut one. Stands right after its row.
 */
export const CHIP_ROW_SCRIPT = `((script) => {
  const row = script.previousElementSibling, PEEK = 14;
  const fit = () => {
    row.style.columnGap = "";
    if (row.scrollWidth <= row.clientWidth + 1) return;
    const box = row.getBoundingClientRect(), rtl = getComputedStyle(row).direction === "rtl", gap = parseFloat(getComputedStyle(row).columnGap);
    const chips = [...row.children].filter((each) => each.offsetWidth);
    const start = (each) => { const at = each.getBoundingClientRect(); return rtl ? box.right - at.right : at.left - box.left; };
    const last = chips.findLastIndex((each) => start(each) <= row.clientWidth - PEEK);
    const wider = row.clientWidth + PEEK - start(chips[last]) - chips[last].offsetWidth;
    if (last < 1 || wider <= 0) return;
    const next = chips[last + 1], closer = next ? start(next) + PEEK - row.clientWidth : Infinity;
    const less = closer / (last + 1), more = wider / last;
    row.style.columnGap = (less < more && gap - less >= 4 ? gap - less : gap + more) + "px";
  };
  fit();
  document.fonts?.ready.then(fit);
  window.addEventListener("resize", fit, { passive: true });
})(document.currentScript)`;

/** Measures the account workspace's top before it paints, and keeps it measured. */
export const ACCOUNT_WORKSPACE_MEASURE_SCRIPT = `(() => {
  const shell = document.querySelector('[data-account-workspace="true"]');
  if (!shell) return;
  let frame = 0;
  const measure = () => {
    frame = 0;
    const top = Math.max(0, shell.getBoundingClientRect().top + window.scrollY);
    const value = \`\${top}px\`;
    if (shell.style.getPropertyValue('--account-workspace-top') !== value) shell.style.setProperty('--account-workspace-top', value);
    shell.setAttribute('data-workspace-ready', '');
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
  const observer = new ResizeObserver(schedule);
  observer.observe(document.body);
  window.addEventListener('resize', schedule, { passive: true });
  document.addEventListener('astro:before-swap', () => { observer.disconnect(); cancelAnimationFrame(frame); window.removeEventListener('resize', schedule); }, { once: true });
  measure();
})();`;

/** A page opened from a link that carries a token: the token stays in the form, not in the address bar or history. */
export const URL_TOKEN_SCRUB_SCRIPT = `// The token stays in the form, not in the address bar or history.
if (location.search) history.replaceState(null, "", location.pathname);`;

/** Right inside the checkout root, before anything below it is parsed: a checkout in progress paints its loading state, and a page without one goes back to the cart. */
export const CHECKOUT_FIRST_PAINT_SCRIPT = `(function () {
  var root = document.getElementById("checkoutPageRoot");
  try {
    var lines = 0;
    try { lines = Object.keys((JSON.parse(localStorage.getItem("cart:v3") || "null") || {}).items || {}).length; } catch (error) {}
    if (sessionStorage.getItem("scalius_checkout_data") || (sessionStorage.getItem("scalius_last_order") && lines === 0)) {
      root.dataset.checkoutState = "loading";
      // Paid in parts: the folded summary keeps the room of its two rows from the first paint.
      try { root.toggleAttribute("data-deposit", JSON.parse(sessionStorage.getItem("scalius_checkout_quote")).due.type === "deposit"); } catch (error) {}
      return;
    }
  } catch (error) {
    // Unreadable storage: the page script names it.
    root.dataset.checkoutState = "loading";
    return;
  }
  root.dataset.checkoutState = "redirect";
  location.replace(location.pathname.replace(/checkout\\/?$/, "cart"));
})();`;

/** Apply pressed before the checkout script has loaded: kept for it, never posted (buyer QA M4). The button's pending words ride on `data-applying`. */
export const GIFT_CARD_EARLY_APPLY_SCRIPT =
  '(function(c){var f=document.getElementById("giftCardForm"),o=document.getElementById("giftCardFold");if(!f)return;if(o&&location.hash==="#giftCardSection")o.open=true;var t=c.getAttribute("data-applying");f.addEventListener("submit",function(e){if(f.dataset.bound==="true")return;e.preventDefault();f.dataset.pending="true";var b=document.getElementById("giftCardApply");if(b)b.textContent=t;});})(document.currentScript);';

/** Footer menus fold on phones and stay open on wide screens. */
export const FOOTER_MENU_FOLD_SCRIPT =
  '(function(){var m=matchMedia("(min-width: 64rem)");var s=function(){document.querySelectorAll(".footer-menu").forEach(function(d){d.open=m.matches;d.firstElementChild.tabIndex=m.matches?-1:0})};s();m.addEventListener("change",s)})()';

/**
 * The shop's name from edge to edge of the footer (just before this script): how many ems wide it is in this shop's own
 * letters, measured again once they have loaded. Without it the name stands a little smaller than the page is wide.
 */
export const FOOTER_NAME_SCRIPT =
  '(function(n){var f=function(){var r=document.createRange();r.selectNodeContents(n);var w=r.getBoundingClientRect().width,s=parseFloat(getComputedStyle(n).fontSize);if(w&&s)n.style.setProperty("--ems",(w/s*1.03).toFixed(3))};f();document.fonts&&(document.fonts.ready.then(f),document.fonts.addEventListener("loadingdone",f))})(document.currentScript.previousElementSibling)';

/** Copies the JSON block just before it (components/WindowGlobals.astro) onto `window` as the parser reaches it: page values for the module scripts, with no value in any script's code. */
export const WINDOW_GLOBALS_SCRIPT =
  '(function(s){var d=JSON.parse(s.previousElementSibling.textContent);for(var k in d)window[k]=d[k]})(document.currentScript)';

/** The sign-in hint before first paint: `whenSignedIn()` / `whenSignedOut()` parts never flash (scripts/app-components.ts keeps it current). */
export const SIGNED_IN_HINT_SCRIPT =
  'document.cookie.split(";").some(function(c){return c.trim()==="cs_auth=1"})&&document.documentElement.setAttribute("data-scalius-signed-in","");';

/**
 * A theme's chrome on a buyer page (components/private/PrivateChrome.astro):
 * the page's colour scheme and sign-in hint copied from `<html>` onto the
 * shadow host just before it, as the parser reaches it, so the theme's
 * `:host([data-color-scheme="dark"])` and signed-in parts never flash (the
 * colour scheme script and scripts/buyer-chrome.ts keep them current).
 */
export const BUYER_CHROME_STATE_SCRIPT =
  '(function(s){var h=s.previousElementSibling,r=document.documentElement,c=r.getAttribute("data-color-scheme");if(!h)return;if(c)h.setAttribute("data-color-scheme",c);h.toggleAttribute("data-scalius-signed-in",r.hasAttribute("data-scalius-signed-in"))})(document.currentScript)';

/** `astro dev` only: React Fast Refresh's preamble, before any island module. */
export const REACT_REFRESH_PREAMBLE = `import RefreshRuntime from "/@react-refresh";
if (!window.$RefreshReg$) {
  RefreshRuntime.injectIntoGlobalHook(window);
  window.$RefreshReg$ = () => {};
  window.$RefreshSig$ = () => (type) => type;
}`;

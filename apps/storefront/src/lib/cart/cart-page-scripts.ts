// The cart page's inline scripts: they run while the page is parsed, before
// any module loads. Constant code, so the page policy names each by its hash
// (lib/inline-script-policy.ts); what they read comes from the DOM and this
// browser's storage.

import { CART_FORM_HASH } from "./form-address";

/**
 * From this many lines on, a phone shows the cart on a page of its own and the form after it, with the lines folded to
 * one row. Up to there cart and form are one page and every line is open.
 */
const MANY_LINES = 4;

/**
 * Before first paint: with nothing saved the empty state shows at once (PERF-01); a cart with nothing physical hides the
 * delivery section, a buyer who chose pickup sees no address fields, and a long cart stands before its form.
 */
export const CART_FIRST_PAINT_SCRIPT = `(function () {
  try {
    var root = document.getElementById("cartPageRoot");
    var cart = JSON.parse(localStorage.getItem("cart:v3") || "null");
    var lines = cart && cart.items && typeof cart.items === "object" ? cart.items : {};
    var items = Object.keys(lines);
    var recovery = "scalius_hosted_payment_recovery";
    if (items.length === 0 && !sessionStorage.getItem("quickBuyData")
      && !localStorage.getItem(recovery) && !sessionStorage.getItem(recovery)) {
      root.dataset.cartState = "empty";
    }
    // Lines are saved: the form shows from first paint, and the lines'
    // names paint below (the script after the skeleton), long before
    // the cart script has loaded and checked them.
    if (items.length > 0) root.dataset.cartPrepaint = "items";
    // How many stays as the page began: the form never comes or goes under a buyer who takes a line out.
    if (items.length >= ${MANY_LINES}) {
      root.dataset.lines = "many";
      var step = function () { root.dataset.step = location.hash === "${CART_FORM_HASH}" ? "details" : "cart"; };
      step();
      window.addEventListener("hashchange", function () { step(); window.scrollTo(0, 0); });
    }
    var physical = items.length === 0 || !!sessionStorage.getItem("quickBuyData") || items.some(function (key) {
      var kind = lines[key] && lines[key].fulfillmentKind;
      return !kind || kind === "physical";
    });
    if (!physical) root.dataset.deliveryNeed = "none";
    if (root.dataset.modeSwitch === "true") {
      var draft = JSON.parse(localStorage.getItem("scalius_checkout_form_draft") || "null");
      if (draft && draft.values && Date.now() - draft.updatedAt <= 7200000 && draft.values.deliveryMode === "pickup") root.dataset.deliveryMode = "pickup";
    }
  } catch (error) {}
})();`;

/** Shows the notice when the quick-buy handoff could not use session storage. */
export const CART_QUICK_BUY_NOTICE_SCRIPT = `(function () {
  try {
    if (new URLSearchParams(location.search).get("quickBuyStorage") === "blocked") {
      document.getElementById("quickBuyStorageNotice").hidden = false;
    }
  } catch {
    // An unreadable URL keeps the notice hidden.
  }
})();`;

/** The saved lines at their size, named, before the cart script loads (this browser's storage only). */
export const CART_LOADING_LINES_SCRIPT = `(function () {
  try {
    var box = document.querySelector("[data-cart-loading]");
    var line = box && box.querySelector("[data-cart-loading-line]");
    var cart = JSON.parse(localStorage.getItem("cart:v3") || "null");
    var lines = cart && cart.items && typeof cart.items === "object" ? cart.items : {};
    var keys = Object.keys(lines).slice(0, 8);
    if (!line || keys.length === 0) return;
    keys.forEach(function (key, index) {
      var row = index === 0 ? line : line.cloneNode(true);
      var name = row.querySelector("[data-cart-loading-name]");
      var text = lines[key] && typeof lines[key].name === "string" ? lines[key].name.slice(0, 200) : "";
      if (name && text) {
        name.className = "line-clamp-2 text-sm font-semibold text-foreground";
        name.textContent = text;
      }
      if (index > 0) box.appendChild(row);
    });
  } catch (error) {}
})();`;

/** Checks the pickup choice the first-paint script restored. */
export const CART_PICKUP_CHOICE_SCRIPT = `(function () {
  var root = document.getElementById("cartPageRoot");
  var pickup = document.querySelector('input[name="deliveryMode"][value="pickup"]');
  if (root && pickup && root.dataset.deliveryMode === "pickup") pickup.checked = true;
})();`;

/**
 * Stands the lines and Place order where they show, before first paint: on a phone the lines before the form and the
 * button at the page's foot; on a wide screen both in the column beside the form, with the sums. So reading and
 * keyboard order follow what is on screen at every width (WCAG 1.3.2, 2.4.3).
 */
export const CART_PLACE_SCRIPT = `(function () {
  var root = document.getElementById("cartPageRoot");
  var grid = root && root.querySelector("[data-cart-grid]");
  var lines = document.getElementById("cartLines");
  var form = document.getElementById("checkoutPanel");
  var aside = document.getElementById("cartAside");
  var dock = root && root.querySelector('[data-part="dock"]');
  var terms = root && root.querySelector("[data-cart-terms]");
  if (!grid || !lines || !form || !aside || !dock) return;
  var wide = window.matchMedia("(min-width: 64rem)");
  var place = function () {
    if ((lines.parentNode === aside) === wide.matches) return;
    var focused = document.activeElement;
    if (wide.matches) {
      aside.insertBefore(lines, aside.firstChild);
      // What must be agreed to comes before the button it holds back.
      if (terms) aside.appendChild(terms);
      aside.appendChild(dock);
    } else {
      grid.insertBefore(lines, form);
      if (terms) root.appendChild(terms);
      root.appendChild(dock);
    }
    if (focused && focused !== document.activeElement && root.contains(focused)) focused.focus({ preventScroll: true });
  };
  place();
  if (wide.addEventListener) wide.addEventListener("change", place);
})();`;

/**
 * The controls that work before the page scripts load: the bar that opens the
 * folded lines and the delivery or pickup choice. One delegated
 * listener each, installed as the page root opens.
 */
export const CART_EARLY_CONTROLS_SCRIPT = `(function () {
  document.addEventListener("click", function (event) {
    var toggle = event.target instanceof Element ? event.target.closest("#orderSummaryToggle") : null;
    var root = document.getElementById("cartPageRoot");
    if (!toggle || !root) return;
    var open = root.dataset.summary !== "open";
    root.dataset.summary = open ? "open" : "closed";
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
  });
  document.addEventListener("change", function (event) {
    var input = event.target;
    var root = document.getElementById("cartPageRoot");
    if (root && input instanceof HTMLInputElement && input.name === "deliveryMode" && input.type === "radio") root.dataset.deliveryMode = input.value;
  });
})();`;

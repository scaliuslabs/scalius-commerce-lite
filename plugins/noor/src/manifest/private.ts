// The buyer's own pages: the cart, the payment step, the receipt and the
// account in Noor's hand. The store draws them from its own parts; a theme
// gives those parts their look as typed values (the SDK's private-pages.md).
// One white page: what the buyer fills in stands on it without a box, what he
// pays stands on the soft ground, a line stands round what he may press, and
// the text face at 600 heads every group. Corners stay the merchant's own
// (Style, Corners): no box names one. The cart page is the whole order for
// cash on delivery, so it names no steps; country and language wait at the end.

const heading = { font: "body", weight: "600", size: 20, leading: "snug" } as const;
const title = { font: "heading", weight: "400", size: 28, leading: "snug" } as const;
/** On the page itself: no ground, no line, no corner. */
const open = { background: "background", "border-width": 0, radius: 0, shadow: "none" } as const;
/** The soft ground: money and what is settled. */
const table = { background: "secondary", "border-width": 0 } as const;
const soft = { ...table, shadow: "none" } as const;
/** A line's photo lies on the soft ground, square as everywhere in the shop. */
const photo = { ...table, radius: 0 } as const;
/** One of several alike, or something to press: a line and no ground. */
const lined = { background: "background", border: "border", "border-width": 1, shadow: "none" } as const;
/** A discount in the words' own colour: no amount reads stronger than the total, whatever the brand colour is. */
const ink = { link: "foreground" } as const;
const total = { font: "body", weight: "600", size: 20 } as const;
const rows = { size: 14 } as const;
const button = { size: 16, weight: "600", shadow: "none" } as const;

const fields = { "field-label": { size: 14, weight: "600" }, input: { background: "background", border: "input", ring: "foreground" } } as const;
const money = {
  "summary-heading": heading, "summary-rows": rows, "summary-total": total, "summary-total-label": { size: 16, weight: "600" },
} as const;
const dialogs = {
  dialog: { background: "card", "border-width": 0, shadow: "lg" },
  "dialog-title": heading, "dialog-text": { ...table, padding: 16 }, "dialog-agree": { ...table, padding: 16 },
  "dialog-back": { weight: "600" }, "dialog-confirm": { size: 16, weight: "600" },
} as const;
const orderLine = {
  line: { radius: 0 }, "line-title": { font: "body", weight: "400", size: 16 }, "line-details": { size: 14 }, "line-price": { font: "body", weight: "600", size: 16 },
} as const;
const talk = {
  conversation: { ...open, padding: 0 }, message: { ...table, padding: 12 }, "message-own": { background: "accent", text: "accent-foreground", "border-width": 0, padding: 12 },
} as const;
const badge = { background: "accent", text: "accent-foreground", "border-width": 0 } as const;
const chrome = { background: "background", border: "border", "border-width": 0 } as const;

export const privatePages = {
  controls: "footer",
  icons: { "cart.empty": { app: "scalius.noor", file: "icons/bag.svg" }, "drawer.empty": { app: "scalius.noor", file: "icons/bag.svg" } },
  pages: {
    cart: {
      layout: [
        { type: "part", part: "notices" },
        { type: "layout", layout: "columns", children: [
          { type: "layout", layout: "stack", children: [
            { type: "layout", layout: "fold", children: [
              { type: "part", part: "lines" }, { type: "part", part: "summary" }, { type: "part", part: "discount" }, { type: "target", target: "cart.page.summary" },
            ] },
            { type: "target", target: "cart.page.below" },
            { type: "part", part: "empty" },
          ] },
          { type: "part", part: "details" },
        ] },
      ],
    },
  },
  tokens: {
    cart: {
      ...fields, ...money, ...dialogs, ...orderLine,
      page: { background: "background" }, frame: { "max-width": 1360 }, chrome, action: button, submit: button,
      notice: { background: "accent", text: "accent-foreground", "border-width": 0 },
      lines: { ...open, padding: 0 }, "lines-heading": title,
      "line-image": { ...photo, width: 72, height: 90, fit: "cover" },
      "line-quantity": { border: "input" }, "line-remove": { size: 14 },
      "fold-toggle": { background: "secondary", border: "input", "border-width": 1, shadow: "none" },
      summary: { ...soft, ...ink, padding: 16 },
      "details-form": { ...open, padding: 0 }, "section-heading": heading,
      dock: { background: "background", border: "border", "border-width": 0, shadow: "none" },
      legal: { size: 14 },
    },
    checkout: {
      ...fields, ...money,
      page: { background: "background" }, frame: { "max-width": 1360 }, chrome, action: button, submit: button, heading: title,
      notice: { background: "accent", text: "accent-foreground", "border-width": 0 },
      summary: { ...open, ...ink, padding: 0 }, "gift-card": { ...open, padding: 0 }, "checkout-empty": { ...soft, padding: 24 },
      "fold-toggle": { background: "secondary", border: "input", "border-width": 1, shadow: "none" },
      "payment-method": lined,
      "payment-chosen": { background: "accent", text: "accent-foreground", muted: "foreground", border: "primary", "border-width": 1 },
      "payment-details": { background: "accent", text: "accent-foreground", "border-width": 0, padding: 16 },
      legal: { size: 14 },
    },
    receipt: {
      ...fields, ...money, ...dialogs, ...orderLine, ...talk,
      page: { background: "background" }, frame: { "max-width": 1360 }, action: button, submit: button,
      status: { ...open, padding: 0 }, "status-title": { ...title, size: 40 }, "status-message": { size: 16 },
      "status-mark": { background: "accent", text: "accent-foreground", "border-width": 0 },
      "status-steps": { ...soft, padding: 16 }, "status-badge": badge,
      summary: { background: "secondary", ...ink }, tracking: { ...soft, padding: 24 }, order: { ...soft, padding: 24 }, "order-facts": { size: 16 },
      delivery: { ...open, padding: 0 }, "section-heading": heading, "delivery-contact": { size: 16 },
      lines: { ...open, padding: 0 }, "lines-heading": heading,
      "line-image": { ...photo, width: 72, height: 90 },
    },
    account: {
      ...fields, ...money, ...dialogs, ...orderLine, ...talk,
      page: { background: "background" }, frame: { "max-width": 1360 }, action: button, "action-critical": button, submit: button,
      navigation: open, "nav-item": { size: 16, weight: "400" }, "nav-current": { size: 16, weight: "600" }, "sign-out": { size: 14, weight: "400" },
      "heading-title": title, "heading-intro": { size: 16 },
      summary: { background: "background", ...ink }, card: lined, "card-title": { ...heading, size: 16 }, "status-badge": badge,
      "line-image": { ...photo, width: 72, height: 90, fit: "cover" },
    },
  },
} as const;

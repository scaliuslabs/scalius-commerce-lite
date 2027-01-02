// Every paper a shop hands out, printed by headless Chromium and read back: the invoice, the packing slip, the parcel
// label, a stack of orders, the purchase order and every report in English and Bangla, the barcode labels with names in
// both, and the buyer's receipt; on A4 and on the small sizes. A paper fails when a word of it is cut off or lies past the sheet's edge,
// when a line of the order is missing, out of its order or only on the screen, when a figure differs from the order's,
// or when it takes more sheets than it should. The papers come from the functions the shop prints with, the figures from
// this file's own arithmetic.
//
//   pnpm test:papers [--only invoice]      PAPERS_OUT=<folder> keeps every PDF, to look at
//   Exit 0: every paper holds; 1: one does not; 2: the check could not run, or no longer sees a planted fault.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { bare, pdfPages } from "./pdf-text.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const at = process.argv.indexOf("--only");
const ONLY = at >= 0 ? process.argv[at + 1] : "";
const OUT = process.env.PAPERS_OUT;
const { tsImport } = await import(pathToFileURL(createRequire(resolve(root, "packages/database/package.json")).resolve("tsx/esm/api")).href);
const load = (path) => tsImport(pathToFileURL(resolve(root, path)).href, import.meta.url);
const [orderPaper, purchasePaper, paper, reports, reportList, reportWords, barcodes, sizes] = await Promise.all([
  load("packages/core/src/modules/orders/invoices/order-paper.ts"),
  load("packages/core/src/modules/inventory/purchase-order-paper.ts"),
  load("packages/shared/src/paper.ts"),
  load("packages/core/src/modules/analytics/reports/html.ts"),
  load("packages/shared/src/analytics-reports.ts"),
  load("packages/shared/src/analytics-report-words.ts"),
  load("packages/core/src/modules/inventory/inventory-label-artifacts.ts"),
  load("apps/admin-v2/src/components/admin/barcode-labels/barcode-label-model.ts"),
]);

// ── What the papers should say: written here, never asked of the code that prints them ───────────

const BENGALI = (text) => text.replace(/\d/gu, (digit) => "০১২৩৪৫৬৭৮৯"[digit]);
const figure = (text, language) => (language === "bn" ? BENGALI(text) : text);
/** 1234567 poisha, as a shop in Bangladesh writes it: 12,345.67 and 1,23,456.78. */
const money = (minor, language) => figure(new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(minor) / 100), language);
const count = (value, language) => figure(new Intl.NumberFormat("en-IN").format(value), language);

const SHOP = {
  companyName: "Dhaka Ghor", legalName: "Dhaka Ghor Textiles Ltd", addressLine1: "House 12, Road 5, Dhanmondi", addressLine2: "Level 3", city: "Dhaka", stateRegion: "", postalCode: "1205", country: "Bangladesh",
  phone: "01712-345678", email: "hello@shop.example.com", taxId: "004412345-0101", invoicePrefix: "INV", invoiceFooterText: "Exchange within 7 days with this invoice.", invoiceLogoUrl: "", socialLinks: [],
};
const NAMES = ["Nakshi Kantha Quilt, hand-stitched by women of Jamalpur", "টাঙ্গাইলের তাঁতের সুতি শাড়ি, ব্লাউজ পিসসহ", "Jamdani Saree (হাফ সিল্ক)", "Terracotta Dinner Plate Set of 6, microwave safe", "Gift mug"];
/** Its number first: a long name may take two lines, and the number stands beside the figures. */
const lineName = (index) => `${String(index + 1).padStart(3, "0")}. ${NAMES[index % NAMES.length]}`;
const ADDRESS = { en: ["Rahim Uddin Ahmed", "House 45/B, Flat 7C, Road 11, Banani", "Gulshan", "Dhaka"], bn: ["মোহাম্মদ আব্দুর রহমান চৌধুরী", "বাড়ি ১২/ক, ফ্ল্যাট ৭বি, রোড ১১, ব্লক ডি, বনশ্রী আবাসিক এলাকা, রামপুরা ব্রিজের পাশে", "খিলগাঁও", "ঢাকা"] };

/** An order of `lines` items, part paid, as the invoice reads it. */
function order(lines, language, orderNumber = 1118) {
  const items = Array.from({ length: lines }, (_, index) => {
    const unitPriceMinor = 185_000 + index * 1_250;
    const quantity = 1 + (index % 3);
    const gross = unitPriceMinor * quantity;
    return { id: `i${index}`, productId: `p${index}`, variantId: `v${index}`, quantity, price: unitPriceMinor / 100, productName: lineName(index), variantLabel: index % 2 ? "Red / Single" : null, unitPriceMinor, lineSubtotalMinor: gross, discountAmountMinor: 0, taxableAmountMinor: gross, taxAmountMinor: 0 };
  });
  const subtotal = items.reduce((sum, item) => sum + item.lineSubtotalMinor, 0);
  const [discount, shipping, paid] = [50_000, 12_000, 30_000];
  const tax = Math.round((subtotal - discount) * 0.075);
  const total = subtotal - discount + shipping + tax;
  const due = total - paid;
  const [customerName, shippingAddress, zoneName, cityName] = ADDRESS[language];
  return {
    status: "issued", invoiceNumber: `INV-0${orderNumber}`, invoiceNum: orderNumber, issuedAt: 1_798_880_000, contentHash: null, renderVersion: "invoice-v2", orderVersion: 1, businessInfo: SHOP, accent: "#0f766e",
    payment: { status: "partial", paidMinor: paid, dueMinor: due, duePlace: "on_delivery", collectMinor: due },
    skus: items.map((item, index) => ({ itemId: item.id, sku: `SKU-${index + 1}` })), parcels: [], deliveryNote: "Please call before you come.",
    order: {
      id: `ord_${orderNumber}`, orderNumber, version: 1, customerName, customerPhone: "+8801812345678", customerEmail: null, customerId: null, shippingAddress, shippingCountryCode: "BD", city: "c", zone: "z", area: null, cityName, zoneName, areaName: null,
      totalAmount: total / 100, shippingCharge: shipping / 100, discountAmount: discount / 100, currencyCode: "BDT", currencyDecimalPlaces: 2, subtotalAmountMinor: subtotal, shippingAmountMinor: shipping, shippingMethodId: "m", shippingMethodName: "Inside Dhaka",
      shippingMethodDescription: null, shippingMethodBaseAmountMinor: shipping, shippingFeeWaived: false, discountAmountMinor: discount, taxAmountMinor: tax, totalAmountMinor: total, taxLabel: "VAT", pricesIncludeTax: false, status: "confirmed", paymentStatus: "partial",
      paymentMethod: "cod", fulfillmentStatus: "pending", paidAmount: paid / 100, balanceDue: due / 100, createdAt: 1_798_870_000, updatedAt: 1_798_870_000, items,
    },
    sums: [subtotal, shipping, discount, tax, total, paid, due],
  };
}

const PHONE = (language) => figure("01812-345678", language);
/** What each paper of an order says, top to bottom: every entry is one line of it, its parts from left to right, or lines that may stand `anywhere`. */
const ON_PAPER = {
  invoice: (document, language) => [
    { anywhere: [["Dhaka Ghor"], [document.invoiceNumber], [document.order.customerName], [PHONE(language)]] },
    ...document.order.items.map((item, index) => [`${String(index + 1).padStart(3, "0")}.`, count(item.quantity, language), money(item.unitPriceMinor, language), money(item.lineSubtotalMinor, language)]),
    ...document.sums.map((minor) => [money(minor, language)]),
  ],
  slip: (document, language) => [
    // The amount stands beside the address on a wide sheet, under it on a narrow one.
    { anywhere: [["Dhaka Ghor"], [document.order.customerName], [PHONE(language)], [money(document.payment.collectMinor, language)]] },
    ...document.order.items.map((item, index) => [`${String(index + 1).padStart(3, "0")}.`, count(item.quantity, language)]),
  ],
  label: (document, language) => [["Dhaka Ghor", `#${figure(String(document.order.orderNumber), language)}`], [document.order.customerName], [PHONE(language)], [money(document.payment.collectMinor, language)]],
};

const SHEETS = { a4: [210, 297], a5: [148, 210], "100×150": [100, 150], "75×100": [75, 100], "80 mm roll": [80, 200] };
/** The sides' white margin, in millimetres: what stands between the words and the sheet's edge. */
const margin = (kind, width) => (kind === "invoice" ? 12 : kind === "label" || width <= 120 ? 4 : 10);

function orderPapers() {
  const papers = [];
  const add = (kind, documents, language, sheet, pages) => {
    const reader = { language, timeZone: "Asia/Dhaka", country: "BD", phoneCountry: "BD" };
    const drawn = documents.map((document, index) => orderPaper.renderOrderPaper(kind, document, reader, documents.length > 1 ? `o${index}` : undefined));
    papers.push({
      name: `${documents.length > 1 ? "stack of " : ""}${kind} ${documents.map((document) => document.order.items.length).join("+")} ${sheet} ${language}`,
      html: paper.paperDocument({ title: drawn[0].title, language, css: orderPaper.orderPaperCss(kind) + drawn.map((one) => one.css).join(""), body: drawn.map((one) => one.html).join("") }),
      sheet: SHEETS[sheet], side: margin(kind, SHEETS[sheet][0]), pages, lines: documents.flatMap((document) => ON_PAPER[kind](document, language)),
      // Loose sheets find each other: every one names its order, and the foot counts them.
      onEverySheet: kind === "label" ? [] : documents.length > 1 ? [figure("111", language)] : [figure("1118", language)],
      numbered: kind !== "label" && documents.length === 1,
    });
  };
  for (const language of ["en", "bn"]) {
    add("invoice", [order(1, language)], language, "a4", [1, 1]);
    add("invoice", [order(6, language)], language, "a4", [1, 1]);
    add("invoice", [order(40, language)], language, "a4", [2, 3]);
    for (const [sheet, most] of [["a4", 3], ["a5", 5], ["100×150", 9]]) add("slip", [order(40, language)], language, sheet, [1, most]);
    add("slip", [order(1, language)], language, "100×150", [1, 1]);
    for (const sheet of ["a4", "100×150", "75×100", "80 mm roll"]) add("label", [order(6, language)], language, sheet, [1, 1]);
    add("invoice", [order(1, language, 1111), order(40, language, 1112), order(6, language, 1113)], language, "a4", [4, 5]);
    add("label", [order(1, language, 1111), order(40, language, 1112), order(6, language, 1113)], language, "100×150", [3, 3]);
  }
  return papers;
}

function purchaseOrders() {
  const lines = Array.from({ length: 40 }, (_, index) => ({ id: `l${index}`, variantId: `v${index}`, productName: lineName(index), optionLabel: index % 2 ? "Red" : null, sku: `SKU-${index + 1}`, quantity: 10 + index, unitCostMinor: 120_050 + index * 75 }));
  const subtotal = lines.reduce((sum, line) => sum + line.quantity * line.unitCostMinor, 0);
  const sums = [subtotal, 150_000, 25_000, 40_000, subtotal + 215_000];
  return ["en", "bn"].map((language) => ({
    name: `purchase order 40 a4 ${language}`,
    html: purchasePaper.renderPurchaseOrderPaper({
      displayNumber: "PO1001", status: "ordered", currency: "BDT", supplier: { name: "Tangail Weavers Cooperative", contactName: "Karim Mia", phone: "+8801711111111", email: null }, destination: { name: "Uttara warehouse" },
      orderedAt: new Date("2027-01-02T10:00:00Z"), createdAt: new Date("2027-01-02T10:00:00Z"), expectedOn: "2027-01-20", reference: "Q-77", notes: "Only staff see this", lines, subtotalMinor: sums[0], shippingMinor: sums[1], otherCostsMinor: sums[2], taxMinor: sums[3], totalMinor: sums[4],
    }, { name: "Uttara warehouse", addressLine1: "Plot 9, Sector 7", addressLine2: null, city: "Dhaka", postalCode: "1230", countryCode: "BD", phone: "01999-000111", isDefault: false }, { letterhead: SHOP, accent: null, language, country: "BD", timeZone: "Asia/Dhaka" }),
    sheet: SHEETS.a4, side: 12, pages: [2, 3], onEverySheet: ["PO1001"], numbered: true, never: ["Only staff see this"],
    lines: [
      { anywhere: [["Dhaka Ghor"], ["Tangail Weavers"], ["Cooperative"], ["Uttara warehouse"], ["Plot 9, Sector 7"]] },
      ...lines.map((line, index) => [`${String(index + 1).padStart(3, "0")}.`, line.sku, count(line.quantity, language), money(line.unitCostMinor, language), money(line.quantity * line.unitCostMinor, language)]),
      ...sums.map((minor) => [money(minor, language)]),
    ],
  }));
}

/** Every report of the list, 92 days or 40 rows of it, with figures as long as a large shop has them. */
function reportPapers() {
  const papers = [];
  for (const language of ["en", "bn"]) for (const report of reportList.ANALYTICS_REPORTS) {
    const rows = report.granularity ? 92 : 40;
    const value = (column, row) => {
      if (column.type === "money") return 98_765_432_10 + row * 101;
      if (column.type === "count") return 12_345 + row;
      if (column.type === "percent") return 28.57;
      if (column.type === "days" || column.type === "number") return 12.5;
      if (column.type === "date") return column.key === "period" ? new Date(Date.UTC(2026, 9, 1 + row)).toISOString().slice(0, 10) : "2026-12-05";
      if (column.type === "enum") return reportList.ANALYTICS_ENUM_VALUES[column.enum][row % reportList.ANALYTICS_ENUM_VALUES[column.enum].length];
      return column.key === "sku" ? `SKU-${row}` : column.key === "phone" ? "+8801712345678" : lineName(row);
    };
    const builder = reports.createReportHtmlBuilder(report, { code: "BDT", decimalPlaces: 2 }, {
      letterhead: SHOP, accent: "#0f766e", range: report.period === "range" ? { from: "2026-10-01", to: "2026-12-31" } : null, granularity: report.granularity ? "day" : null, sort: report.defaultSort,
      timeZone: "Asia/Dhaka", country: "BD", today: "2027-01-02", printedAt: new Date("2027-01-02T12:52:00Z"),
    }, reportWords.analyticsReportWords(language));
    for (let row = 0; row < rows; row += 1) builder.append({ id: String(row), values: Object.fromEntries(report.columns.map((column) => [column.key, value(column, row)])) });
    builder.appendTotals(Object.fromEntries(report.columns.map((column) => [column.key, column.summable ? (column.type === "money" ? 98_765_432_10 * 7 : 86_420) : null])));
    const html = builder.finish([]).chunks.join("");
    const sideways = /size:A4 landscape/u.test(html);
    const figures = report.columns.filter((column) => column.type === "money" || column.type === "count");
    papers.push({
      name: `report ${report.id} ${language}`, html, sheet: sideways ? [297, 210] : SHEETS.a4, side: sideways ? 10 : 12, pages: [2, 8], onEverySheet: [], numbered: true,
      lines: [
        ["Dhaka Ghor"],
        ...Array.from({ length: rows }, (_, row) => figures.map((column) => (column.type === "money" ? money : count)(value(column, row), language))),
        report.columns.filter((column) => column.summable && figures.includes(column)).map((column) => (column.type === "money" ? money(98_765_432_10 * 7, language) : count(86_420, language))),
      ].filter((line) => line.length !== 0),
    });
  }
  return papers;
}

/** Every sheet and roll the label page offers, and a size of the merchant's own: seven of each of four variants. */
function barcodeLabels() {
  const variants = [["Nakshi Kantha Quilt, hand-stitched by women of Jamalpur", "Red / Single"], ["টাঙ্গাইলের তাঁতের সুতি শাড়ি, ব্লাউজ পিসসহ", "লাল"], ["Jute Floor Rug", "120 cm"], ["Gift mug", null]]
    .map(([productName, optionLabel], index) => ({ id: `v${index}`, productName, optionLabel, sku: `SKU-${index + 1}`, effectivePrice: 2_500 + index, barcode: "8901234000014", barcodeType: "ean13" }));
  return [...sizes.LABEL_PRESETS, sizes.getLabelPreset("own", { widthMm: 76, heightMm: 51 })].map(({ id, ...preset }) => {
    const artifact = barcodes.buildInventoryLabelArtifact(variants, {
      format: "html", mode: "job", locale: "en", quantities: Object.fromEntries(variants.map((variant) => [variant.id, 7])), order: "selected", preset: { ...preset, cropMarks: preset.columns > 1 },
      startOffset: 0, alignment: { xMm: 0, yMm: 0 }, content: { showProduct: true, showVariant: true, showSku: true, showPrice: true },
    }, { code: "BDT", symbol: "৳" });
    const pages = Math.ceil(28 / (preset.columns * preset.rows));
    return { name: `barcode labels ${id}`, html: String(artifact.body).replace(/<script>.*<\/script>/su, ""), sheet: [preset.pageWidthMm, preset.pageHeightMm], side: 0, pages: [pages, pages], onEverySheet: [], lines: [], times: [["8901234000014", 28], ["2,503", 7], ["SKU-4", 7]] };
  });
}

// ── Printing and reading back ────────────────────────────────────────────────────────────────────

/**
 * The words that do not stand whole on the sheet: past its edge, cut by a box around them, or not drawn at all. Only a
 * label's own shortening is left: a product's name and a note end in "…" there, and a parcel label's list of items is
 * what the room left over holds.
 */
const cutWords = () => {
  const SHORTENED = ".label .label-note, .label .label-more, .label .product";
  const cut = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!node.data.trim() || element.closest("style, script, svg")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
    const say = (why) => cut.push(`"${node.data.trim().slice(0, 40)}" ${why}`);
    if (rects.length === 0) { say("is not drawn"); continue; }
    for (const rect of rects) {
      const short = element.closest(SHORTENED);
      // What a shortened name keeps is whole: its first line stands under no edge.
      if (short && rect === rects[0] && rect.top + rect.height * 0.25 < short.getBoundingClientRect().top) { say("has its top cut off"); break; }
      if (!short && (rect.left < -0.5 || rect.right > document.documentElement.clientWidth + 0.5)) { say("lies past the sheet's edge"); break; }
      const box = (() => {
        for (let around = element; around && around !== document.body; around = around.parentElement) {
          if (short || getComputedStyle(around).overflow === "visible") continue;
          const clip = around.getBoundingClientRect();
          if (rect.left < clip.left - 1 || rect.right > clip.right + 1 || rect.top + rect.height * 0.25 < clip.top || rect.bottom - rect.height * 0.25 > clip.bottom) return around;
        }
        return null;
      })();
      if (box) { say(`is cut off by .${box.className || box.tagName.toLowerCase()}`); break; }
    }
  }
  return [...new Set(cut)];
};

/** The expected lines, looked for from the top: each on a line of its own, under the one before it. */
function missingLines(pages, lines) {
  const read = pages.flatMap((page) => page.lines);
  const problems = [];
  let from = 0;
  for (const line of lines) {
    if (line.anywhere) { problems.push(...line.anywhere.flatMap((one) => missingLines(pages, [one]))); continue; }
    const parts = line.map(bare);
    const holds = (text) => { let position = 0; return parts.every((part) => { const found = text.indexOf(part, position); position = found + part.length; return found >= 0; }); };
    const found = read.findIndex((text, index) => index >= from && holds(text));
    if (found < 0) problems.push(`does not say "${line.join(" ")}"${read.some(holds) ? " where it belongs" : ""}`);
    else from = found + 1;
  }
  return problems.length > 4 ? [...problems.slice(0, 4), `and ${problems.length - 4} more lines`] : problems;
}

async function readPaper(page, entry) {
  const [width, height] = entry.sheet;
  const px = (mm) => Math.floor((mm * 96) / 25.4);
  await page.setViewportSize({ width: px(width - entry.side * 2), height: px(height - entry.side * 2) });
  if (entry.html) await page.setContent(entry.html, { waitUntil: "load" });
  else await entry.open(page);
  await page.emulateMedia({ media: "print" });
  const problems = entry.cut === false ? [] : await page.evaluate(cutWords);
  await page.emulateMedia({ media: null });
  const pdf = await page.pdf({ width: `${width}mm`, height: `${height}mm`, preferCSSPageSize: true });
  if (OUT) writeFileSync(resolve(OUT, `${entry.name.replace(/[^\p{L}\p{N}+×]+/gu, "-")}.pdf`), pdf);
  const pages = pdfPages(pdf);
  const all = pages.flatMap((one) => one.lines).join("\n");
  const [least, most] = entry.pages;
  if (pages.length < least || pages.length > most) problems.push(`takes ${pages.length} sheets, not ${least === most ? least : `${least} to ${most}`}`);
  if (Math.abs(pages[0].width - width) > 1 || Math.abs(pages[0].height - height) > 1) problems.push(`is ${pages[0].width} × ${pages[0].height} mm, not ${width} × ${height}`);
  problems.push(...missingLines(pages, entry.lines));
  for (const [index, one] of pages.entries()) {
    const text = one.lines.join("\n");
    if (!text) problems.push(`has nothing on sheet ${index + 1}`);
    for (const words of entry.onEverySheet) if (!text.includes(bare(words))) problems.push(`sheet ${index + 1} does not name ${words}`);
    const foot = one.lines.at(-1) ?? "";
    if (entry.numbered && ![foot, foot.replace(/[০-৯]/gu, (digit) => "০১২৩৪৫৬৭৮৯".indexOf(digit))].some((line) => line.includes(String(index + 1)))) problems.push(`sheet ${index + 1} is not numbered`);
  }
  for (const words of entry.never ?? []) if (all.includes(bare(words))) problems.push(`says "${words}"`);
  for (const [words, times] of entry.times ?? []) if (all.split(bare(words)).length - 1 !== times) problems.push(`says "${words}" ${all.split(bare(words)).length - 1} times, not ${times}`);
  return problems;
}

// ── The buyer's receipt: the storefront's own page, from its gallery ─────────────────────────────

async function startGallery() {
  const child = spawn(process.execPath, [resolve(root, "apps/storefront/scripts/gallery-server.mjs"), "--port", "0", "--quiet"], { cwd: root, stdio: ["ignore", "pipe", "inherit"], env: process.env });
  process.once("exit", () => child.kill("SIGKILL"));
  return new Promise((done, fail) => {
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
      const url = /Storefront gallery: (http:\/\/[^/\s]+)/u.exec(text)?.[1];
      if (url) done({ url, stop: () => child.kill("SIGKILL") });
    });
    child.once("exit", (code) => fail(new Error(`the gallery exited (${code}) before it listened`)));
  });
}

/** The receipt of the theme editor's sample order, its two lines ten times over, so that it runs onto a second sheet. */
async function receipt(url) {
  const answer = await fetch(`${url}/__gallery/private-theme`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "papers-receipt", state: "base", page: "sample-receipt", privatePages: {} }) });
  if (!answer.ok) throw new Error(`the gallery has no receipt: ${answer.status} ${(await answer.text()).slice(0, 200)}`);
  const { id } = await answer.json();
  const entry = {
    name: "receipt a4 en", sheet: SHEETS.a4, side: 8, pages: [2, 2], onEverySheet: [], lines: [], cut: false,
    open: async (page) => {
      await page.goto(`${url}/__gallery/e/${id}`, { waitUntil: "load" });
      const seen = await page.evaluate(() => {
        const lines = [...document.querySelectorAll(".order-success-print-item")];
        for (let copy = 1; copy < 10; copy += 1) for (const line of lines) lines[0].parentElement.append(line.cloneNode(true));
        document.querySelectorAll(".order-success-print-item").forEach((line, index) => { const name = line.querySelector('[data-part="line-title"], a, p'); name.textContent = `${String(index + 1).padStart(3, "0")}.`; });
        const amount = (row) => document.querySelector(`[data-summary-row="${row}"]`)?.lastElementChild.textContent.match(/[\d,.]+/u)?.[0];
        return { count: document.querySelectorAll(".order-success-print-item").length, photos: document.querySelectorAll('.order-success-print-item [data-part="line-image"]').length, amounts: ["subtotal", "delivery", "total", "due"].map(amount) };
      });
      const [subtotal, delivery, total, due] = seen.amounts.map((amount) => Number(amount?.replaceAll(",", "")));
      if (seen.count !== 20 || seen.photos === 0 || !(total > 0) || subtotal + delivery !== total || due !== total) throw new Error(`the sample receipt changed: ${JSON.stringify(seen)}`);
      entry.lines = [...seen.amounts.map((amount) => [amount]), ...Array.from({ length: seen.count }, (_, index) => [`${String(index + 1).padStart(3, "0")}.`])];
    },
  };
  return entry;
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────────

/** The check itself, checked: three faults planted in one invoice, each of which it must name. */
async function seesFaults(page) {
  const [entry] = orderPapers().filter(({ name }) => name === "invoice 40 a4 en");
  const last = entry.html.lastIndexOf("<tr>");
  const faults = {
    "a word cut off": [entry.html.replace("</style>", ".invoice table{width:112%}</style>"), /past the sheet's edge/u],
    "a missing last line": [entry.html.slice(0, last) + entry.html.slice(entry.html.indexOf("</tr>", last) + 5), /does not say "040\./u],
    "a wrong amount": [entry.html.replace(money(185_000, "en"), money(185_001, "en")), /does not say "001\./u],
  };
  const unseen = [];
  for (const [name, [html, says]] of Object.entries(faults)) {
    if (html === entry.html) unseen.push(`${name}: it could not be planted`);
    else if (!(await readPaper(page, { ...entry, name: `planted ${name}`, html })).some((problem) => says.test(problem))) unseen.push(name);
  }
  return unseen;
}

let gallery = null;
let browser = null;
try {
  if (OUT) mkdirSync(OUT, { recursive: true });
  browser = await chromium.launch();
  const page = await browser.newPage();
  const unseen = await seesFaults(page);
  if (unseen.length > 0) throw new Error(`the check no longer sees ${unseen.join(", ")}`);
  const papers = [...orderPapers(), ...purchaseOrders(), ...reportPapers(), ...barcodeLabels()].filter(({ name }) => name.includes(ONLY));
  if ("receipt a4 en".includes(ONLY)) {
    gallery = await startGallery();
    papers.push(await receipt(gallery.url));
  }
  if (papers.length === 0) throw new Error(`no paper is called "${ONLY}"`);
  let failed = 0;
  for (const entry of papers) {
    const problems = await readPaper(page, entry);
    if (problems.length === 0) continue;
    failed += 1;
    console.log(`FAIL ${entry.name}\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
  }
  console.log(`${papers.length - failed} of ${papers.length} papers hold.`);
  process.exitCode = failed > 0 ? 1 : 0;
} catch (error) {
  console.error(`The papers could not be checked: ${error instanceof Error ? error.stack : error}`);
  process.exitCode = 2;
} finally {
  await browser?.close();
  gallery?.stop();
}

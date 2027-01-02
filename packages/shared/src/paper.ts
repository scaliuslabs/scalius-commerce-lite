// What every paper a store prints shares (the invoice, the packing slip, the
// parcel label, the purchase order, a report): one sheet of styles, the
// store's letterhead and the line at the foot of each page. Plain HTML text, so
// the server and the dashboard print the same paper, and a test can print it.
//
// Black text on white, whatever the theme or the device: many shops print in
// black and white. The theme gives its logo and one thin line of its colour.
import { storedCountryNameIn } from "./address";
import { escapeHtml } from "./html-escape";
import { localeDigits } from "./locale-format";
import { mediaImageUrl } from "./media-variants";
import { formatBdMobile } from "./phone-input";

export type PaperLanguage = "en" | "bn";

/** Text in a paper: escaped, "" for nothing. */
export const text = (value: string | number | null | undefined): string => escapeHtml(String(value ?? ""));

/** Whose paper it is, as Settings, Store details has it. */
export interface Letterhead {
  companyName: string;
  legalName: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  stateRegion: string;
  postalCode: string;
  country: string;
  phone: string;
  email: string;
  taxId: string;
  /** The logo on papers: the store's own choice for them, else its theme's; "" for none. */
  invoiceLogoUrl: string;
}

/** The business name a paper is written under; "" until Settings, Store details has one. */
export const letterheadName = (letterhead: Pick<Letterhead, "companyName" | "legalName">): string =>
  letterhead.companyName.trim() || letterhead.legalName.trim();

/** The store's phone as people write it (01712-345678), in the paper's digits; any other number as the store typed it. */
export const letterheadPhone = (phone: string, digits: string): string => localeDigits(formatBdMobile(phone.trim()), digits);

/** The theme's colour for the one line under the letterhead: a hex colour dark enough to be seen on paper, else null. */
export function paperAccent(color: string | null | undefined): string | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(color?.trim() ?? "")?.[1];
  if (!hex) return null;
  const [red, green, blue] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
  return 0.299 * red + 0.587 * green + 0.114 * blue <= 200 ? `#${hex.toLowerCase()}` : null;
}

/** One `<p>` for each line that says something. */
export const paperLines = (lines: ReadonlyArray<string | null | undefined | false>, className = ""): string =>
  lines.filter((line): line is string => Boolean(line && line.trim()))
    .map((line) => `<p${className ? ` class="${className}"` : ""}>${text(line)}</p>`).join("");

/**
 * The head of a paper: who writes it on the left, what it is on the right.
 * `title` is the paper's name, `facts` the lines under it (its number, its day).
 */
export function letterheadHtml(letterhead: Letterhead, paper: {
  title: string;
  /** Lines under the title, already HTML. */
  facts: string;
  /** "TIN/BIN", in the paper's language. */
  taxIdLabel: string;
  language: PaperLanguage;
  /** Whose digits the phone is written in (`readerFormat().locale`). */
  digits: string;
  accent?: string | null;
}): string {
  const name = letterheadName(letterhead);
  const accent = paperAccent(paper.accent);
  return `<header class="paper-head"${accent ? ` style="border-color:${accent}"` : ""}><div class="paper-shop">${
    letterhead.invoiceLogoUrl ? `<img src="${text(mediaImageUrl(letterhead.invoiceLogoUrl, 480))}" alt="">` : ""
  }<div>${name ? `<p class="paper-name">${text(name)}</p>` : ""}${paperLines([
    letterhead.companyName.trim() && letterhead.legalName.trim() !== name ? letterhead.legalName : null,
    [letterhead.addressLine1, letterhead.addressLine2].filter((line) => line.trim()).join(", "),
    [
      letterhead.city, letterhead.stateRegion, letterhead.postalCode,
      // The country as saved ("Bangladesh"), in the paper's language.
      storedCountryNameIn(letterhead.country, paper.language),
    ].filter((line) => line.trim()).join(", "),
    [letterheadPhone(letterhead.phone, paper.digits), letterhead.email].filter((line) => line.trim()).join(" · "),
    letterhead.taxId.trim() ? `${paper.taxIdLabel}: ${letterhead.taxId}` : null,
  ])}</div></div><div class="paper-title"><h1>${text(paper.title)}</h1>${paper.facts}</div></header>`;
}

/** Text inside a CSS string, which may not close the style element either. */
const cssText = (value: string): string => `"${value.replace(/[\\"<>\n\r]/g, (character) => `\\${character.codePointAt(0)!.toString(16)} `)}"`;

/** What a paper needs in words at the foot of each page. */
const PAGE = { en: { page: "Page ", of: " of ", after: "" }, bn: { page: "পৃষ্ঠা ", of: " / ", after: "" } } as const;

const FOOT_FONT = "font:8pt/1.4 var(--paper-font,system-ui,sans-serif);color:#444";

/**
 * The line at the foot of each page: what the paper is on the left ("Invoice
 * INV-00012 · Order #1118"), its page on the right. In a stack of papers each
 * counts its own pages, so a sheet that got mixed up finds its way back; the
 * paper's element then has `style="page:<name>"`. A browser without page
 * margins (Safari, Firefox) leaves the line out and prints its own.
 */
export function pageFootCss(foot: { label: string; language: PaperLanguage; /** One of a stack: its page name. */ name?: string }): string {
  const words = PAGE[foot.language];
  const style = foot.language === "bn" ? ",bengali" : "";
  const left = `@bottom-left{content:${cssText(foot.label)};${FOOT_FONT}}`;
  return foot.name
    ? `@page ${foot.name}{counter-increment:${foot.name};${left}@bottom-right{content:${cssText(words.page)} counter(${foot.name}${style});${FOOT_FONT}}}`
    : `@page{${left}@bottom-right{content:${cssText(words.page)} counter(page${style}) ${cssText(words.of)} counter(pages${style});${FOOT_FONT}}}`;
}

/**
 * The styles of a paper, for everything inside `.paper`. Two colours of text
 * only, both readable on a cheap printer, and no fill. A row never breaks over
 * two pages, a table says its columns again on each.
 */
export const PAPER_CSS = `
.paper{--paper-font:Inter,system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans Bengali","Nirmala UI","Kohinoor Bangla",Arial,sans-serif;background:#fff;color:#111;font:10pt/1.45 var(--paper-font);text-align:start;overflow-wrap:break-word}
.paper:lang(bn){line-height:1.6}
.paper,.paper *{box-sizing:border-box;margin:0;padding:0}
.paper small{display:block;font-size:8.5pt;color:#444}
.paper h1{font-size:16pt;font-weight:700;line-height:1.25}
.paper h2{font-size:8.5pt;font-weight:600;color:#444}
.paper code{display:inline-block;max-width:100%;font:inherit;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em}
.paper .strong{font-weight:700}
.paper .muted{color:#444}
.paper .nowrap{white-space:nowrap}
.paper-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8mm;padding-bottom:4mm;border-bottom:.5mm solid #111}
.paper-shop{display:flex;align-items:flex-start;gap:4mm;min-width:0}
.paper-shop img{display:block;max-height:16mm;max-width:42mm;object-fit:contain}
.paper-name{font-size:12pt;font-weight:700}
.paper-title{flex:none;max-width:45%;text-align:end}
.paper-parts{display:grid;grid-template-columns:repeat(auto-fit,minmax(45mm,1fr));gap:4mm 8mm;margin:5mm 0}
.paper table{width:100%;border-collapse:collapse}
.paper thead{display:table-header-group}
.paper tr{break-inside:avoid}
.paper th{padding:1.5mm 2mm;border-bottom:.3mm solid #111;text-align:start;vertical-align:bottom;font-size:8.5pt;font-weight:600}
.paper td{padding:1.8mm 2mm;border-bottom:.2mm solid #ccc;vertical-align:top}
.paper th:first-child,.paper td:first-child{padding-inline-start:0}
.paper th:last-child,.paper td:last-child{padding-inline-end:0}
.paper .num{text-align:end;white-space:nowrap;font-variant-numeric:tabular-nums}
.paper th.num{white-space:normal}
.paper-totals{width:84mm;max-width:100%;margin:3mm 0 0 auto;font-variant-numeric:tabular-nums}
.paper-totals div{display:flex;justify-content:space-between;gap:6mm;padding:.8mm 0}
.paper-totals dd{flex:none;text-align:end;white-space:nowrap}
.paper-totals .grand{margin-top:1mm;padding-top:1.8mm;border-top:.3mm solid #111;font-size:11.5pt;font-weight:700}
.paper-end{break-inside:avoid}
.paper-note{margin-top:6mm;padding-top:3mm;border-top:.2mm solid #ccc;text-align:center;font-size:8.5pt;color:#444;white-space:pre-line}
`;

/** A paper as a document of its own. Its language is the paper's; no script, and nothing loaded but the logo. */
export const paperDocument = (paper: { title: string; language: PaperLanguage; css: string; body: string }): string =>
  `<!doctype html><html lang="${paper.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
  + `<title>${text(paper.title)}</title><style>body{margin:0;background:#fff}${PAPER_CSS}${paper.css}</style></head><body>${paper.body}</body></html>`;

// The one reader of a number written by a person or a spreadsheet: a typed
// price, a cell of an import, a specification. "12,50" is twelve and a half
// in Germany; read as in the United States it is 1250, so what a mark means
// comes from the caller (`NumberStyle`), and text that fits two readings is
// refused, never guessed.
import { cachedFormatter, formatNumber, numberFormatter, numberLocale } from "./locale-format";
import { toLatinDigits } from "./phone-input";

/** What a lone mark before exactly three digits means ("1.250", "1,250"); null: nobody can know. */
type MarkMeaning = "decimal" | "group" | null;

export interface NumberStyle {
  point: MarkMeaning;
  comma: MarkMeaning;
}

/** Text programs write: a decimal point, no grouping. */
export const POINT_DECIMAL: NumberStyle = { point: "decimal", comma: null };

/** A number as programs write it: "12.5", "0.0000005" (never "5e-7"), "NaN" when it is none. */
export function numberText(value: number): string {
  return formatNumber(value, "en", { useGrouping: false, maximumFractionDigits: 20 });
}

function marksOf(locale: string): { decimal: string; group: string } {
  return cachedFormatter("marks", locale, undefined, (tag) => {
    // Seven digits: some languages (Spanish, Polish) group from five.
    const parts = numberFormatter(tag, { minimumFractionDigits: 1 }).formatToParts(1_234_567.5);
    const mark = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return { decimal: mark("decimal") === "," ? "," : ".", group: mark("group") };
  });
}

/**
 * How numbers are written in a store: as the dashboard shows them in this
 * language and country, so what a field shows reads back as itself. English
 * shows some countries a decimal point where people there write a comma
 * (Brazil): there "1.250" is refused, not read as one and a quarter.
 */
export function numberStyle(language: string, region: string): NumberStyle {
  const shown = marksOf(numberLocale(language, region));
  const own = marksOf(numberLocale(new Intl.Locale(`und-${region}`).maximize().language, region));
  const meaning = (mark: "." | ","): MarkMeaning => {
    if (mark === shown.decimal) return mark === own.group ? null : "decimal";
    return mark === shown.group ? "group" : null;
  };
  return { point: meaning("."), comma: meaning(",") };
}

const GROUPS_OF_THREE = /^[1-9]\d{0,2}(?=([., '’]))(?:\1\d{3})+$/;
/** Lakh and crore: 1,25,000. */
const GROUPS_OF_TWO = /^[1-9]\d{0,2}(?=([., '’]))(?:\1\d{2})+\1\d{3}$/;

/** Digits as programs write them: "012.50" is "12.5", exactly, however many there are. */
function plainDigits(whole: string, fraction: string): string {
  const units = whole.replace(/^0+(?=\d)/, "") || "0";
  const rest = fraction.replace(/0+$/, "");
  return rest ? `${units}.${rest}` : units;
}

/** The number `text` is, written plainly, when `decimal` is its decimal mark; null when it can't be. */
function readingWith(text: string, decimal: "." | ","): string | null {
  const at = text.indexOf(decimal);
  if (at !== text.lastIndexOf(decimal)) return null;
  const whole = at === -1 ? text : text.slice(0, at);
  const fraction = at === -1 ? "" : text.slice(at + 1);
  if (!/^\d*$/.test(fraction) || (!whole && !fraction)) return null;
  if (whole && !/^\d+$/.test(whole) && !GROUPS_OF_THREE.test(whole) && !GROUPS_OF_TWO.test(whole)) return null;
  return plainDigits(whole.replace(/\D/g, ""), fraction);
}

/** Both readings of unsigned text, digits of any script and Arabic marks understood. */
function readingsOf(raw: string): { text: string; point: string | null; comma: string | null } {
  const plain = toLatinDigits(raw).replace(/[\u061c\u200e\u200f]/g, "").replace(/\s+/g, " ").trim().replace(/٬/g, "'");
  // The Arabic decimal mark, and the danda typed for a point, are never a group.
  const certain = /[٫।]/.test(plain);
  const text = plain.replace(/[٫।]/g, ".");
  return { text, point: readingWith(text, "."), comma: certain ? null : readingWith(text, ",") };
}

/** Whether the text is a number in some country's writing, so a refusal is about its marks, not its letters. */
export function isNumberText(raw: string): boolean {
  const { point, comma } = readingsOf(raw);
  return point !== null || comma !== null;
}

/** Whether the text can only be a number whose decimal mark is `mark`. */
export function provesDecimal(raw: string, mark: "." | ","): boolean {
  const { point, comma } = readingsOf(raw);
  return mark === "." ? point !== null && comma === null : comma !== null && point === null;
}

/**
 * The number written in `raw` as programs write it ("1250.5"), exactly: "" for
 * blank text, "NaN" for text that is no number or could be two. Text with one
 * possible reading ("12.50", "1.234,5", "0,500") is that number, except that a
 * comma is no decimal mark where the store groups with it: there "12,50" is a
 * slip for 1,250 or 12,500.
 */
export function readNumberText(raw: string, style: NumberStyle): string {
  const signed = /^\s*[-−]\s*/.exec(raw);
  const { text, point, comma } = readingsOf(signed ? raw.slice(signed[0].length) : raw);
  if (!text) return signed ? "NaN" : "";
  let value: string | null;
  if (point === null) value = style.point === "decimal" && style.comma === "group" ? null : comma;
  else if (comma === null || comma === point) value = point;
  else if (text.includes(",")) value = style.comma === "decimal" ? comma : style.comma === "group" ? point : null;
  else value = style.point === "decimal" ? point : style.point === "group" ? comma : null;
  if (value === null) return "NaN";
  return signed && value !== "0" ? `-${value}` : value;
}

/** The same as a number: null for blank text, NaN for text that is no number or could be two. */
export function readNumber(raw: string, style: NumberStyle): number | null {
  const text = readNumberText(raw, style);
  if (text === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : Number.NaN;
}

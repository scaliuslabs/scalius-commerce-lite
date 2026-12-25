// How a document (an email, an SMS, an invoice) writes its numbers: in its reader's
// language and country, as the pages they bought on do, whatever language its words
// are in. A German buyer of a store with English words reads "Total 1.299,50 €, due
// 24. Dezember 2026".
import { formatMoney } from "./currency";
import { dateLocale, formatDateTime, formatNumber, localeDigits, numberLocale } from "./locale-format";
import { formatAmount, moneyLocale, placeMoneySymbol } from "./money-format";

/** Whose numbers: a page language ("de") and a country ("DE"), null where none is known. */
export interface ReaderLocale {
  language: string;
  region: string | null;
}

export type ReaderFormat = ReturnType<typeof readerFormat>;

export function readerFormat(reader: ReaderLocale) {
  const { language, region } = reader;
  const locale = numberLocale(language, region);
  return {
    reader,
    /** The locale of numbers, for a helper that takes one (`formatOrderNumberIn`). */
    locale,
    count: (value: number) => formatNumber(value, locale),
    /** Text that holds digits (a phone, an order number) in the reader's digits. */
    digits: (text: string) => localeDigits(text, locale),
    date: (value: Date | number, options: Intl.DateTimeFormatOptions) => formatDateTime(value, dateLocale(language, region), options),
    money: (amount: number, code: string) => formatMoney(amount, { code, language, region }),
    /** An accounting document's amount: the currency's code and all its decimals ("BDT 1,250.00", "1.250,00 EUR"). */
    codedMoney: (amount: number, code: string, decimals: number) => {
      const money = moneyLocale(code, language, region);
      return placeMoneySymbol(formatAmount(Math.abs(amount), money, decimals), code, money, amount < 0);
    },
  };
}

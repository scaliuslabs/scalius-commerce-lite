/**
 * What customs asks about a SKU when a parcel leaves the country: its tariff
 * (HS) code, where it was made, and what it is in English. Three nullable
 * columns of the SKU, as staff, an import file and an app write them.
 */
import { z } from "zod";

const CODE = /^\d{6,14}$/;
const COUNTRY = /^[A-Z]{2}$/;
export const CUSTOMS_DESCRIPTION_MAX = 100;

/** A tariff code as people write it ("6109.10", "6109 10"), its digits only. */
export const customsCodeDigits = (value: string): string => value.replace(/[.\s-]/g, "");
export const isCustomsCode = (value: string): boolean => CODE.test(value);

/** A fact left out keeps what the SKU has; null clears it. */
export const skuCustomsInputSchema = z.object({
  code: z.string().regex(CODE, "Send the customs (HS) code as 6 to 14 digits, without dots.").nullable().optional()
    .describe("The customs tariff (HS) code: 6 to 14 digits."),
  originCountry: z.string().regex(COUNTRY, "Send the country as its ISO 3166-1 alpha-2 code (BD).").nullable().optional()
    .describe("Where the goods were made (ISO 3166-1 alpha-2)."),
  description: z.string().trim().min(1).max(CUSTOMS_DESCRIPTION_MAX)
    .regex(/^\P{Cc}*$/u, "Write the customs description on one line.").nullable().optional()
    .describe("What it is, in English, for customs."),
}).strict();
export type SkuCustomsInput = z.infer<typeof skuCustomsInputSchema>;

/** As a SKU is read: null when it has none of them. */
export const skuCustomsSchema = z.object({
  code: z.string().nullable(),
  originCountry: z.string().nullable(),
  description: z.string().nullable(),
});
export type SkuCustoms = z.infer<typeof skuCustomsSchema>;

export const NO_SKU_CUSTOMS: SkuCustoms = { code: null, originCountry: null, description: null };

export interface SkuCustomsColumns { customsCode: string | null; originCountry: string | null; customsDescription: string | null }

/** The columns a write sets: none when it leaves the facts alone, all three when it clears them. */
export function skuCustomsColumns(input: SkuCustomsInput | null | undefined): Partial<SkuCustomsColumns> {
  if (input === undefined) return {};
  const facts = input ?? NO_SKU_CUSTOMS;
  return {
    ...(facts.code !== undefined ? { customsCode: facts.code } : {}),
    ...(facts.originCountry !== undefined ? { originCountry: facts.originCountry } : {}),
    ...(facts.description !== undefined ? { customsDescription: facts.description } : {}),
  };
}

export function skuCustomsOf(row: SkuCustomsColumns): SkuCustoms | null {
  return row.customsCode === null && row.originCountry === null && row.customsDescription === null
    ? null
    : { code: row.customsCode, originCountry: row.originCountry, description: row.customsDescription };
}

/** A stored SKU as the dashboard reads it: its three columns as `customs`. */
export function withSkuCustoms<T extends SkuCustomsColumns>({ customsCode, originCountry, customsDescription, ...row }: T):
  Omit<T, keyof SkuCustomsColumns> & { customs: SkuCustoms | null } {
  return { ...row, customs: skuCustomsOf({ customsCode, originCountry, customsDescription }) };
}

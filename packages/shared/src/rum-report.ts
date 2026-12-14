// The report endpoint's side (apps/storefront/src/pages/api/rum.ts): the payload
// is checked, then one Workers Analytics Engine data point is written when the
// `RUM` binding exists. Numbers and three small words only; the query that reads
// them is in docs/STOREFRONT-PERFORMANCE.md.
import { z } from "zod";
import { RUM_CONNECTIONS, RUM_DEVICES, RUM_PAGE_TYPES, type RumReport } from "./rum";

/** A report is a few dozen bytes; anything near this is not one. */
export const RUM_MAX_BODY_BYTES = 512;

// Bounds a real page view cannot exceed: a metric above them is a bad clock or a forged body, not a sample.
const MAX_MS = 60_000;
const MAX_CLS = 20;

const milliseconds = z.number().finite().min(0).max(MAX_MS);

const reportSchema = z
  .object({
    page: z.enum(RUM_PAGE_TYPES),
    device: z.enum(RUM_DEVICES),
    connection: z.enum(RUM_CONNECTIONS),
    lcp: milliseconds.optional(),
    inp: milliseconds.optional(),
    cls: z.number().finite().min(0).max(MAX_CLS).optional(),
  })
  .strict()
  .refine((report) => report.lcp !== undefined || report.inp !== undefined || report.cls !== undefined, {
    message: "a report carries at least one metric",
  });

/** The report in a request body, or null when it is not one. */
export function parseRumReport(body: string): RumReport | null {
  if (body.length > RUM_MAX_BODY_BYTES) return null;
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const result = reportSchema.safeParse(json);
  return result.success ? result.data : null;
}

/** The part of Workers Analytics Engine this file uses (the storefront declares no Workers types globally). */
export interface RumDataset {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

/** A metric the page view did not produce is written as -1 (a column cannot be null): queries filter `>= 0`. */
const ABSENT = -1;

/**
 * Columns: index1 and blob1 the page type, blob2 the device, blob3 the
 * connection, blob4 the store host (stores sharing an account's dataset stay
 * apart), blob5 the build; double1 LCP ms, double2 INP ms, double3 CLS.
 * The index is the page type so the sampling Analytics Engine applies under
 * load keeps a rare page (checkout) as well covered as a busy one.
 */
export function rumDataPoint(report: RumReport, host: string, build: string) {
  return {
    indexes: [report.page],
    blobs: [report.page, report.device, report.connection, host.slice(0, 96), build.slice(0, 32)],
    doubles: [report.lcp ?? ABSENT, report.inp ?? ABSENT, report.cls ?? ABSENT],
  };
}

/** Writes the report; a missing dataset or a failed write never fails the request. */
export function recordRumReport(dataset: RumDataset | undefined, report: RumReport, host: string, build: string): boolean {
  if (!dataset) return false;
  try {
    dataset.writeDataPoint(rumDataPoint(report, host, build));
    return true;
  } catch {
    return false;
  }
}

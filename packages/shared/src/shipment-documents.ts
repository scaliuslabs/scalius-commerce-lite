/**
 * A parcel's papers: what a courier app sends with a booking (its label, and
 * the papers of a parcel abroad), as a link it hosts or as a PDF the store
 * keeps privately (`shipment_documents`).
 *
 * A paper is never worth its parcel: the parcel is booked at the courier
 * whatever its paper looks like, so one the store cannot keep is recorded as
 * missing with why, and the booking stands.
 */
import { base64UrlToBytes } from "./base64url";

export const SHIPMENT_DOCUMENT_KINDS = ["label", "commercial_invoice", "customs_declaration", "other"] as const;
export type ShipmentDocumentKind = (typeof SHIPMENT_DOCUMENT_KINDS)[number];

/** Why a paper is missing: the app's to mend, or the store's own (`not_stored`). */
export const SHIPMENT_DOCUMENT_FAULTS = ["too_large", "not_pdf", "bad_link", "not_stored"] as const;
export type ShipmentDocumentFault = (typeof SHIPMENT_DOCUMENT_FAULTS)[number];

/** The app's faults, as its author reads them in the app's log. The parcel is booked in each. */
export const SHIPMENT_PAPER_FAULT_WORDS: Readonly<Record<Exclude<ShipmentDocumentFault, "not_stored">, string>> = {
  too_large: "The label is a PDF larger than 1 MiB, so the store did not keep it. Send a smaller one, or `{ url }`.",
  not_pdf: "The label's `pdfBase64` is no base64 of a PDF (it begins with `%PDF-`), so the store did not keep it.",
  bad_link: "The label is neither `{ url }`, an https address of at most 2048 characters without a user name or password, nor `{ pdfBase64 }`, so the store did not keep it.",
};

/** The largest PDF the store keeps: 1 MiB, before base64. */
export const SHIPMENT_DOCUMENT_MAX_BYTES = 1024 * 1024;
/** The R2 prefix; the media hostname never serves `private/`. */
export const SHIPMENT_DOCUMENT_R2_PREFIX = "private/shipment-documents/";

export type ShipmentPaper = { url: string } | { pdfBase64: string };

/** What an app answered where a paper belongs, as one: something of no such shape is a paper without a usable link, so it is missing and said. */
export function asShipmentPaper(answered: unknown): unknown {
  if (answered === null || answered === undefined) return null;
  const { url, pdfBase64 } = answered as Partial<Record<"url" | "pdfBase64", unknown>>;
  if (typeof url === "string" && url) return { url };
  return typeof pdfBase64 === "string" ? { pdfBase64 } : { url: "" };
}
export type ReadShipmentPaper = { url: string } | { pdf: Uint8Array<ArrayBuffer> } | { missing: keyof typeof SHIPMENT_PAPER_FAULT_WORDS };

/** What a courier sent, judged by itself: an https link, a PDF within the limit, or why it is neither. Never throws. */
export function readShipmentPaper(paper: ShipmentPaper): ReadShipmentPaper {
  if ("url" in paper) {
    const link = paper.url.length <= 2048 && URL.canParse(paper.url) ? new URL(paper.url) : null;
    // As the parser writes it: a control character in the text would refuse the shipment's row.
    return link?.protocol === "https:" && !link.username && !link.password && link.href.length <= 2048 ? { url: link.href } : { missing: "bad_link" };
  }
  // Base64 is a third longer than its bytes, and lines add a little: past twice the limit nothing needs decoding.
  if (paper.pdfBase64.length > 2 * SHIPMENT_DOCUMENT_MAX_BYTES) return { missing: "too_large" };
  let pdf: Uint8Array<ArrayBuffer>;
  try {
    // Line breaks and spaces are no part of base64: `atob` passes over them.
    pdf = base64UrlToBytes(paper.pdfBase64);
  } catch {
    return { missing: "not_pdf" };
  }
  if (pdf.byteLength > SHIPMENT_DOCUMENT_MAX_BYTES) return { missing: "too_large" };
  return String.fromCharCode(...pdf.subarray(0, 5)) === "%PDF-" ? { pdf } : { missing: "not_pdf" };
}

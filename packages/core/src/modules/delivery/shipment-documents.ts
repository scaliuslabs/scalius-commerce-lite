// A parcel's papers (`shipment_documents`): a PDF a courier app sent with a
// booking, kept in the store's private files, or why the store has none. The
// parcel is booked at the courier whatever becomes of its paper, so nothing
// here ever throws at a booking. A link the courier hosts stays where it was,
// on the shipment (`label_url`); only staff download a kept PDF, through the
// dashboard's API.
import { deliveryShipments, orders, shipmentDocuments } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import type { CourierShipment } from "@scalius/shared/plugins/providers";
import {
  readShipmentPaper,
  SHIPMENT_DOCUMENT_R2_PREFIX,
  type ShipmentDocumentFault,
  type ShipmentDocumentKind,
} from "@scalius/shared/shipment-documents";
import { and, eq, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NotFoundError, ServiceUnavailableError } from "@scalius/core/errors";
import type { Courier } from "./couriers/port";

/** The label's place among a shipment's papers. */
const LABEL = { position: 0, kind: "label", name: "Label" } as const;

/**
 * Keeps the label a courier answered. The link it hosts comes back for the
 * shipment's own column; a PDF goes to the private files, once a shipment.
 * The row is written before the file: whatever happens between the two, the
 * erasure finds the file by its row. `shipment` is asked only when there is
 * something to keep.
 */
export async function keepLabel(
  db: Database,
  courier: Pick<Courier, "id" | "files" | "reportPaper">,
  label: CourierShipment["label"] | undefined,
  shipment: () => string | Promise<string | null>,
): Promise<string | undefined> {
  if (!label) return undefined;
  const paper = readShipmentPaper(label);
  if ("url" in paper) return paper.url;
  try {
    const shipmentId = await shipment();
    if (shipmentId) await keepPaper(db, courier.files, shipmentId, paper);
    if ("missing" in paper) await courier.reportPaper?.(paper.missing);
  } catch (error) {
    console.error("[delivery] a parcel's label could not be recorded", { courier: courier.id, error: error instanceof Error ? error.name : typeof error });
  }
  return undefined;
}

async function keepPaper(
  db: Database,
  files: R2Bucket | undefined,
  shipmentId: string,
  paper: { pdf: Uint8Array<ArrayBuffer> } | { missing: ShipmentDocumentFault },
): Promise<void> {
  const kept = "pdf" in paper && files
    ? { objectKey: `${SHIPMENT_DOCUMENT_R2_PREFIX}${nanoid(32)}`, missing: null }
    : { objectKey: null, missing: "missing" in paper ? paper.missing : "not_stored" as const };
  // One already kept stays; one that was missing may arrive after all.
  const [row] = await db.insert(shipmentDocuments).values({ shipmentId, ...LABEL, ...kept })
    .onConflictDoUpdate({
      target: [shipmentDocuments.shipmentId, shipmentDocuments.position],
      set: kept,
      setWhere: sql`${shipmentDocuments.missing} IS NOT NULL`,
    })
    .returning({ objectKey: shipmentDocuments.objectKey });
  if (!row?.objectKey || !("pdf" in paper)) return;
  try {
    await files!.put(row.objectKey, paper.pdf, { httpMetadata: { contentType: "application/pdf" } });
  } catch (error) {
    console.error("[delivery] a parcel's label could not be stored", { shipmentId, error: error instanceof Error ? error.name : typeof error });
    await db.update(shipmentDocuments).set({ objectKey: null, missing: "not_stored" })
      .where(and(eq(shipmentDocuments.shipmentId, shipmentId), eq(shipmentDocuments.position, LABEL.position)));
  }
}

/** The shipment that waits for the booking a courier was asked about by its reference. */
export async function shipmentAwaiting(db: Database, providerId: string, reference: string, codeLength: number): Promise<string | null> {
  const { id, orderId, metadata } = deliveryShipments;
  // A later booking's reference is the order's id and a code (`courierReference`).
  const row = await db.select({ id }).from(deliveryShipments).where(and(
    sql`${orderId} IN (${reference}, ${reference.slice(0, -(codeLength + 1))})`,
    eq(deliveryShipments.providerId, providerId),
    eq(deliveryShipments.status, "reconcile_required"),
    sql`coalesce(CASE WHEN json_valid(${metadata}) THEN json_extract(${metadata}, '$.merchantOrderId') END, ${orderId}) = ${reference}`,
  )).limit(1).get();
  return row?.id ?? null;
}

/** A shipment's papers as staff read them, in their places. */
export interface ShipmentDocumentView {
  kind: ShipmentDocumentKind;
  name: string;
  /** Where staff open it: the courier's page, or this API's own address of the kept PDF. Null: it is missing. */
  url: string | null;
  missing: ShipmentDocumentFault | null;
}

/** The papers of the shipment row beside it, in the same statement. */
export function shipmentDocumentsSql() {
  return sql<string>`(SELECT json_group_array(json_object('position', paper.position, 'kind', paper.kind, 'name', paper.name, 'url', paper.url, 'missing', paper.missing))
    FROM ${shipmentDocuments} AS paper WHERE paper.shipment_id = ${deliveryShipments.id})`;
}

export function presentShipmentDocuments(shipment: { id: string; orderId: string; documents: string }): ShipmentDocumentView[] {
  const papers = JSON.parse(shipment.documents) as Array<ShipmentDocumentView & { position: number }>;
  return papers.sort((a, b) => a.position - b.position).map(({ position, kind, name, url, missing }) => ({
    kind,
    name,
    url: missing ? null : url ?? `/api/v1/admin/orders/${encodeURIComponent(shipment.orderId)}/shipments/${encodeURIComponent(shipment.id)}/documents/${position}`,
    missing,
  }));
}

/** A kept PDF of one of the order's shipments, and what to call it. Throws the same 404 whatever is not there. */
export async function openShipmentDocument(
  db: Database,
  files: R2Bucket | undefined,
  input: { orderId: string; shipmentId: string; position: number },
): Promise<{ body: ReadableStream; size: number; filename: string }> {
  const row = await db.select({ objectKey: shipmentDocuments.objectKey, name: shipmentDocuments.name, orderNumber: orders.orderNumber })
    .from(shipmentDocuments)
    .innerJoin(deliveryShipments, eq(deliveryShipments.id, shipmentDocuments.shipmentId))
    .innerJoin(orders, eq(orders.id, deliveryShipments.orderId))
    .where(and(
      eq(shipmentDocuments.shipmentId, input.shipmentId),
      eq(shipmentDocuments.position, input.position),
      eq(deliveryShipments.orderId, input.orderId),
      isNull(shipmentDocuments.missing),
    )).get();
  const object = row?.objectKey ? await files?.get(row.objectKey) : null;
  if (!row || !object?.body) throw new NotFoundError("This paper is not here any more. Get it from the courier's own page.");
  return { body: object.body, size: object.size, filename: `${row.name} ${row.orderNumber ?? input.orderId}.pdf` };
}

/** Deletes a shipment's papers, the files first: a row is the only name of its file. */
export async function deleteShipmentDocuments(db: Database, files: R2Bucket | undefined, shipmentId: string): Promise<void> {
  const rows = await db.select({ objectKey: shipmentDocuments.objectKey }).from(shipmentDocuments).where(eq(shipmentDocuments.shipmentId, shipmentId)).all();
  if (rows.length === 0) return;
  const keys = rows.flatMap(({ objectKey }) => objectKey ?? []);
  if (keys.length > 0) {
    if (!files) throw new ServiceUnavailableError("The parcel's label can't be deleted right now. Try again in a moment.");
    await files.delete(keys);
  }
  await db.delete(shipmentDocuments).where(eq(shipmentDocuments.shipmentId, shipmentId));
}

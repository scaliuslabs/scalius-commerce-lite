// A parcel's papers (`shipment_documents`): a PDF a courier app sent with a
// booking, kept in the store's private files, or why the store has none. The
// parcel is booked at the courier whatever becomes of its paper, so the booking
// is written first, and with it the paper's row: it names the file and says
// "missing" until the file is there. A Worker that ends in between leaves a
// booked parcel and a paper that reads as missing, and the erasure finds every
// file by its row. A link the courier hosts is the shipment's own (`label_url`);
// only staff download a kept PDF, through the dashboard's API.
import { deliveryShipments, orders, shipmentDocuments } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import type { CourierShipment } from "@scalius/shared/plugins/providers";
import {
  readShipmentPaper,
  SHIPMENT_DOCUMENT_R2_PREFIX,
  type ShipmentDocumentFault,
  type ShipmentDocumentKind,
} from "@scalius/shared/shipment-documents";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NotFoundError, ServiceUnavailableError } from "@scalius/core/errors";
import type { Courier } from "./couriers/port";

/** How long a booking waits for the storage; a file that lands later is still kept, or deleted when nobody waits for it. */
const STORE_LIMIT_MS = 10_000;

/** A paper on its way: what its row says until the file is stored. */
export interface ParcelPaper {
  position: number;
  kind: ShipmentDocumentKind;
  name: string;
  objectKey: string | null;
  missing: ShipmentDocumentFault;
  pdf: Uint8Array<ArrayBuffer> | null;
  courier: Pick<Courier, "id" | "files" | "reportPaper">;
}

/** The label a courier answered: its own link, for the shipment, or a paper to keep. Writes nothing. */
export function readLabel(courier: ParcelPaper["courier"], label: CourierShipment["label"] | undefined): { labelUrl?: string; paper?: ParcelPaper } {
  if (!label) return {};
  const read = readShipmentPaper(label);
  if ("url" in read) return { labelUrl: read.url };
  const pdf = "pdf" in read ? read.pdf : null;
  return { paper: {
    position: 0, kind: "label", name: "Label", pdf, courier,
    objectKey: pdf && courier.files ? `${SHIPMENT_DOCUMENT_R2_PREFIX}${nanoid(32)}` : null,
    missing: "missing" in read ? read.missing : "not_stored",
  } };
}

/** The paper's row, for the batch that writes the booking. A stored one stays; a missing one keeps the name of the file it may have. */
export function paperRow(db: Database, shipmentId: string, { position, kind, name, objectKey, missing }: ParcelPaper) {
  return db.insert(shipmentDocuments).values({ shipmentId, position, kind, name, objectKey, missing })
    .onConflictDoUpdate({
      target: [shipmentDocuments.shipmentId, shipmentDocuments.position],
      set: {
        objectKey: sql`coalesce(${shipmentDocuments.objectKey}, excluded.object_key)`,
        missing: sql`excluded.missing`,
      },
      setWhere: and(sql`${shipmentDocuments.missing} IS NOT NULL`, or(isNull(shipmentDocuments.objectKey), sql`excluded.object_key IS NOT NULL`)),
    })
    .returning({ objectKey: shipmentDocuments.objectKey });
}

/** Stores the file its written row waits for, and tells the app's author of a paper nobody could use. Never throws: the booking stands. */
export async function storePaper(db: Database, shipmentId: string, { position, objectKey, missing, pdf, courier }: ParcelPaper): Promise<void> {
  const { files } = courier;
  const failed = (error: unknown) => {
    console.error("[delivery] a parcel's paper was not kept", { shipmentId, courier: courier.id, error: error instanceof Error ? error.name : typeof error });
  };
  if (missing !== "not_stored") return courier.reportPaper?.(missing).catch(failed);
  if (!pdf || !objectKey || !files) return;
  const stored = files.put(objectKey, pdf, { httpMetadata: { contentType: "application/pdf" } }).then(async () => {
    const waiting = await db.update(shipmentDocuments).set({ missing: null })
      .where(and(eq(shipmentDocuments.shipmentId, shipmentId), eq(shipmentDocuments.position, position), eq(shipmentDocuments.objectKey, objectKey)))
      .returning({ position: shipmentDocuments.position });
    // Its row went meanwhile (the customer was erased): the file goes after it.
    if (waiting.length === 0) await files.delete(objectKey);
  }).catch(failed);
  let limit: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([stored, new Promise<void>((resolve) => { limit = setTimeout(resolve, STORE_LIMIT_MS); })]);
  clearTimeout(limit);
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

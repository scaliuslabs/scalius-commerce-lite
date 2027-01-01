import type { InventoryMovement } from "~/lib/api-query-options/inventory";
import type { inventoryMessages } from "~/i18n/inventory";

type Key = keyof typeof inventoryMessages.en;

/**
 * What a history row shows instead of the stored note: catalog labels, the
 * purchase order or transfer it was booked on, and a note a person typed.
 */
export type MovementNote = {
  labels: Key[];
  note: string | null;
  /** "Purchase order PO1001" / "Transfer T1001": the document's label and its number. */
  document?: { label: "notePurchaseOrder" | "noteTransfer"; number: string };
  /** "Imported 3 licence keys" / "Revoked 2 unused licence keys": the row names the product and variant. */
  keys?: { label: "noteKeysImported" | "noteKeyImported" | "noteKeysRevoked" | "noteKeyRevoked"; count: number };
};

const ADJUST_REASONS: Record<string, Key> = {
  received: "reason_received",
  return: "reason_return",
  damage: "reason_damage",
  theft: "reason_theft",
  sample: "reason_sample",
  own_use: "reason_own_use",
  expired: "reason_expired",
  correction: "reason_correction",
  other: "reason_other",
};

// Fixed reasons sent by the warehouse scanner.
const SCANNER_REASONS: Record<string, Key> = {
  "Quick Receive": "reason_received",
  Receiving: "reason_received",
  "Quick Deduct": "reason_removed",
  Damaged: "reason_damage",
  "Sample or gift": "reason_sample",
  "Own use": "reason_own_use",
  Expired: "reason_expired",
  Returned: "reason_return",
  Correction: "reason_correction",
  Transfer: "reason_transfer",
  "Undo scanner adjustment": "reason_undo",
};

/** The reasons the store itself writes for a count; any other was typed by a person or an app. */
const OWN_COUNT_REASONS = new Set(["Manual stocktake", "Stocktake", "Bulk edit", "Bulk stock count"]);

/**
 * Stored movement notes are server sentences ("Received on purchase order PO1001",
 * "Stocktake: Option matrix edit") with an optional note a person typed. Map the
 * known sentences to catalog labels and keep only the person's own words.
 */
export function describeMovementNote(
  movement: Pick<InventoryMovement, "notes" | "orderId" | "actorType"> & Partial<Pick<InventoryMovement, "stockDelta" | "quantity">>,
): MovementNote {
  const text = movement.notes?.trim() ?? "";
  if (!text) return { labels: [], note: null };

  // Licence keys: how many, in merchant words. Older rows also named the
  // key pool by its internal id ("3 keys into dga_…"); that never shows.
  const keys = /^Licence keys \((Imported|Revoked)\)(?:: [\s\S]*)?$/.exec(text);
  if (keys) {
    const count = Math.abs(movement.stockDelta ?? movement.quantity ?? 0);
    const label = keys[1] === "Imported"
      ? count === 1 ? "noteKeyImported" : "noteKeysImported"
      : count === 1 ? "noteKeyRevoked" : "noteKeysRevoked";
    return { labels: [], note: null, keys: { label, count } };
  }

  const manual = /^Manual adjustment \((\w+)\)(?:: ([\s\S]*))?$/.exec(text);
  if (manual) {
    return { labels: ADJUST_REASONS[manual[1]!] ? [ADJUST_REASONS[manual[1]!]!] : [], note: manual[2] || null };
  }

  const scanner = /^Scanner adjustment \(([^)]*)\)(?:: ([\s\S]*))?$/.exec(text);
  if (scanner) {
    const reason = SCANNER_REASONS[scanner[1]!];
    return { labels: reason ? ["sourceScanner", reason] : ["sourceScanner"], note: scanner[2] || null };
  }

  const stocktake = /^Stocktake \(([\s\S]*?)\): set from -?\d+ to -?\d+(?:: ([\s\S]*))?$/.exec(text);
  if (stocktake) {
    const typed = [stocktake[1], stocktake[2]].filter((part) => part && !OWN_COUNT_REASONS.has(part));
    return { labels: ["sourceStockCount"], note: typed.join(" · ") || null };
  }

  // Purchasing and transfers (the type badge says received / out / in): name the document.
  const received = /^Received on purchase order (\S+)$/.exec(text);
  if (received) return { labels: [], note: null, document: { label: "notePurchaseOrder", number: received[1]! } };
  const moved = /^(?:Shipped|Received|Lost) on transfer ([^\s:]+)(?:: \d+)?$/.exec(text);
  if (moved) return { labels: [], note: null, document: { label: "noteTransfer", number: moved[1]! } };
  const returned = /^Returned to origin: transfer (\S+) cancelled$/.exec(text);
  if (returned) {
    return { labels: ["sourceTransferCancelled"], note: null, document: { label: "noteTransfer", number: returned[1]! } };
  }

  if (/^Stocktake: Initial /.test(text) || /^Stocktake: Allocated /.test(text)) {
    return { labels: ["sourceProductCreated"], note: null };
  }
  if (text.startsWith("Stocktake: ")) return { labels: ["sourceProductEdit"], note: null };
  if (/rollback/i.test(text)) return { labels: ["sourceCheckoutFailed"], note: null };
  if (/^expired /.test(text)) return { labels: ["sourceHoldExpired"], note: null };

  // What else the system wrote, the type badge and the order link already say: only people's notes stay.
  const typedByPerson = movement.actorType !== "system" && !movement.orderId;
  return { labels: [], note: typedByPerson ? text : null };
}

// A count says what stands on a shelf, a correction only by how much it moved.
// The ledger row tells them apart by its note, whichever way the count came in
// (the stock window, the scanner, a file, the bulk editor, a bulk run, the
// product form): a parcel found with its buyer asks for it (`counted-out.ts`).
import { inventoryMovements } from "@scalius/database/schema";
import { startsWithText } from "../../utils/text-match";

/** The note of a counted quantity; the product form's rows begin with the same word. */
export const countNote = (reason: string, from: number, to: number, typed?: string | null): string =>
    `Stocktake (${reason}): set from ${from} to ${to}${typed ? `: ${typed}` : ""}`;

export const isCount = startsWithText(inventoryMovements.notes, "Stocktake");

// src/integrations/email/proof.ts
// What was seen of a row's sender: when somebody of the store sent themselves
// a test through it, and whether it writes to everybody. It holds for that
// sender and that address alone, so a changed choice counts as untried again;
// saving new keys forgets it too.

import type { Database } from "@scalius/database/client";
import { systemKv } from "@scalius/database/schema";
import { MESSAGE_ROWS, type MessageRowId } from "@scalius/shared/message-purposes";
import { inArray } from "drizzle-orm";
import { getSystemKv, getSystemKvMany, putSystemKv } from "../../utils/system-kv";
import type { EmailRow, EmailRuntimeSettings } from "./provider";

export interface EmailProof {
  /** When a test was taken (epoch seconds); null before. */
  testedAt: number | null;
  /** The account writes only to addresses it has proved; null where nobody knows. */
  trial: boolean | null;
}

const KEY = (row: MessageRowId) => `email-proof:${row}`;
const UNTRIED: EmailProof = { testedAt: null, trial: null };

function proofOf(value: string | null | undefined, { provider, from }: EmailRow): EmailProof {
  const kept = value ? JSON.parse(value) as EmailRow & EmailProof : null;
  return kept && kept.provider === provider && kept.from === from ? { testedAt: kept.testedAt, trial: kept.trial } : UNTRIED;
}

export async function readEmailProofs(db: Database, settings: EmailRuntimeSettings): Promise<Record<MessageRowId, EmailProof>> {
  const kept = await getSystemKvMany(db, MESSAGE_ROWS.map(KEY));
  return { store: proofOf(kept.get(KEY("store")), settings.store), marketing: proofOf(kept.get(KEY("marketing")), settings.marketing) };
}

export const keepEmailProof = (db: Database, row: MessageRowId, { provider, from }: EmailRow, proof: EmailProof): Promise<void> =>
  putSystemKv(db, KEY(row), JSON.stringify({ provider, from, ...proof }));

/** A real message was refused because its reader's address is not proved with the service. Best effort. */
export async function noteEmailTrial(db: Database, row: MessageRowId, sender: EmailRow): Promise<void> {
  try {
    const known = proofOf(await getSystemKv(db, KEY(row)), sender);
    if (known.trial !== true) await keepEmailProof(db, row, sender, { ...known, trial: true });
  } catch (error) {
    console.error("[Email] The sender's trial mode was not noted:", error instanceof Error ? error.name : "error");
  }
}

/** The statement that forgets what was seen of these rows (in the batch of a save). */
export const forgetEmailProofs = (db: Database, rows: readonly MessageRowId[]) => db.delete(systemKv).where(inArray(systemKv.key, rows.map(KEY)));

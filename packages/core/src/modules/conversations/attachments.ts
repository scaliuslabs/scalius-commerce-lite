// Conversation image attachments (Wave A §4.3, C7). The browser pipeline scales
// and re-encodes the photo; the API Worker reads its type from the bytes and
// writes it again from the parts a still picture needs (`still-photo.ts`: no
// EXIF, no place) and stores it under the private R2 prefix. No Worker re-encodes images. This
// module records, authorises, serves and sweeps those objects. Attachments are
// never public: every read goes through a thread access check.

import type { Database } from "@scalius/database/client";
import { conversationAttachments, conversationChannelPhotos, conversationMessages } from "@scalius/database/schema";
import {
  CONVERSATION_LIMITS,
  conversationAttachmentR2Key,
} from "@scalius/shared/conversation";
import { and, asc, eq, gt, isNull, lt } from "drizzle-orm";
import { AppError, NotFoundError, ValidationError } from "../../errors";
import { nanoid } from "nanoid";
import type { ConversationActor } from "./types";
import { sha256Hex } from "@scalius/shared/hash";
import type { StillPhoto } from "@scalius/shared/still-photo";

/** Staged but unattached uploads one uploader may hold per thread at once. */
const MAX_STAGED_PER_UPLOADER = 6;
const SWEEP_BATCH = 50;

export function newConversationAttachmentId(): string {
  return `att_${nanoid(20)}`;
}

function uploaderFor(actor: ConversationActor): { type: "customer" | "guest_receipt" | "staff"; ref: string } {
  if (actor.kind === "customer") return { type: "customer", ref: actor.customerId };
  if (actor.kind === "guest_receipt") return { type: "guest_receipt", ref: actor.orderId };
  return { type: "staff", ref: actor.userId };
}

export interface StagedAttachment {
  id: string;
  conversationId: string;
  mediaType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
}

/**
 * Stores an already cleaned photo for a thread and records the unattached
 * row. The object is written first; a failed row insert deletes it again.
 */
export async function stageConversationAttachment(
  db: Database,
  bucket: R2Bucket,
  input: {
    conversationId: string;
    actor: ConversationActor;
    photo: StillPhoto;
  },
): Promise<StagedAttachment> {
  const sizeBytes = input.photo.bytes.byteLength;
  if (sizeBytes < 1 || sizeBytes > CONVERSATION_LIMITS.attachmentBytes) {
    throw new ValidationError("Images must be 5 MB or smaller.");
  }
  const uploader = uploaderFor(input.actor);
  const staged = await db
    .select({ id: conversationAttachments.id })
    .from(conversationAttachments)
    .where(and(
      eq(conversationAttachments.conversationId, input.conversationId),
      isNull(conversationAttachments.messageId),
      eq(conversationAttachments.uploaderType, uploader.type),
      eq(conversationAttachments.uploaderRef, uploader.ref),
    ))
    .limit(MAX_STAGED_PER_UPLOADER)
    .all();
  if (staged.length >= MAX_STAGED_PER_UPLOADER) {
    // Not a rate: the images stay until the buyer sends or removes them.
    throw new AppError(409, "attachments_pending", "Send or remove the images you already added first.");
  }

  const id = newConversationAttachmentId();
  const r2Key = conversationAttachmentR2Key(input.conversationId, id);
  const sha256 = await sha256Hex(input.photo.bytes.buffer);
  await bucket.put(r2Key, input.photo.bytes, {
    httpMetadata: { contentType: input.photo.mediaType },
  });
  try {
    await db.insert(conversationAttachments).values({
      id,
      conversationId: input.conversationId,
      uploaderType: uploader.type,
      uploaderRef: uploader.ref,
      r2Key,
      mediaType: input.photo.mediaType,
      sizeBytes,
      width: input.photo.width,
      height: input.photo.height,
      sha256,
      createdAt: Math.floor(Date.now() / 1000),
    });
  } catch (error) {
    await bucket.delete(r2Key).catch(() => undefined);
    throw error;
  }
  return {
    id,
    conversationId: input.conversationId,
    mediaType: input.photo.mediaType,
    sizeBytes,
    width: input.photo.width,
    height: input.photo.height,
  };
}

/**
 * The stored object key of an attachment this reader may see. Buyers see
 * attachments of public lines in their thread, and their own staged uploads;
 * staff see every attachment of the thread.
 */
export async function resolveConversationAttachment(
  db: Database,
  input: { conversationId: string; attachmentId: string; reader: ConversationActor },
): Promise<{ r2Key: string; mediaType: string; sizeBytes: number }> {
  const row = await db
    .select({
      r2Key: conversationAttachments.r2Key,
      mediaType: conversationAttachments.mediaType,
      sizeBytes: conversationAttachments.sizeBytes,
      messageId: conversationAttachments.messageId,
      uploaderType: conversationAttachments.uploaderType,
      uploaderRef: conversationAttachments.uploaderRef,
      visibility: conversationMessages.visibility,
    })
    .from(conversationAttachments)
    .leftJoin(conversationMessages, eq(conversationMessages.id, conversationAttachments.messageId))
    .where(and(
      eq(conversationAttachments.id, input.attachmentId),
      eq(conversationAttachments.conversationId, input.conversationId),
    ))
    .get();
  if (!row) return resolveChannelPhoto(db, input);
  if (input.reader.kind !== "staff") {
    const uploader = uploaderFor(input.reader);
    const ownStaged = !row.messageId && row.uploaderType === uploader.type && row.uploaderRef === uploader.ref;
    if (!ownStaged && row.visibility !== "public") throw new NotFoundError("Attachment not found");
  }
  return { r2Key: row.r2Key, mediaType: row.mediaType, sizeBytes: row.sizeBytes };
}

/** A photo a buyer sent on a chat channel (channel-photos.ts), once it is kept: staff alone read those threads. */
async function resolveChannelPhoto(
  db: Database,
  input: { conversationId: string; attachmentId: string; reader: ConversationActor },
): Promise<{ r2Key: string; mediaType: string; sizeBytes: number }> {
  const photo = input.reader.kind === "staff"
    ? await db.select({ mediaType: conversationChannelPhotos.mediaType, sizeBytes: conversationChannelPhotos.sizeBytes }).from(conversationChannelPhotos)
      .where(and(
        eq(conversationChannelPhotos.id, input.attachmentId),
        eq(conversationChannelPhotos.conversationId, input.conversationId),
        eq(conversationChannelPhotos.status, "kept"),
      )).get()
    : undefined;
  if (!photo) throw new NotFoundError("Attachment not found");
  return { r2Key: conversationAttachmentR2Key(input.conversationId, input.attachmentId), mediaType: photo.mediaType!, sizeBytes: photo.sizeBytes! };
}

/**
 * Releases a buyer's own upload that no message or claim took: the row, then
 * its object. A buyer's send stages its images first; when the send is then
 * refused (a rate limit, a lapsed session, a refused claim) the storefront
 * releases what it staged, so images nobody sees never fill the uploader's
 * six staged places. An upload already sent, or someone else's, is not found.
 */
export async function discardStagedConversationAttachment(
  db: Database,
  bucket: R2Bucket | undefined,
  input: { attachmentId: string; actor: ConversationActor },
): Promise<void> {
  if (input.actor.kind === "staff") throw new NotFoundError("Attachment not found");
  const uploader = uploaderFor(input.actor);
  const removed = await db.delete(conversationAttachments)
    .where(and(
      eq(conversationAttachments.id, input.attachmentId),
      isNull(conversationAttachments.messageId),
      eq(conversationAttachments.uploaderType, uploader.type),
      eq(conversationAttachments.uploaderRef, uploader.ref),
    ))
    .returning({ r2Key: conversationAttachments.r2Key });
  const row = removed[0];
  if (!row) throw new NotFoundError("Attachment not found");
  // A row gone with its object left behind is harmless (never served); the object goes too when it can.
  await bucket?.delete(row.r2Key).catch(() => undefined);
}

/** Deletes uploads never attached within the orphan window (the 15-minute cron). */
export async function sweepOrphanConversationAttachments(
  db: Database,
  bucket: R2Bucket | undefined,
  options: { now?: number; limit?: number; afterId?: string } = {},
): Promise<{ scanned: number; deleted: number; lastId?: string | null }> {
  if (!bucket) return { scanned: 0, deleted: 0 };
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const rows = await db
    .select({ id: conversationAttachments.id, r2Key: conversationAttachments.r2Key })
    .from(conversationAttachments)
    .where(and(
      isNull(conversationAttachments.messageId),
      options.afterId ? gt(conversationAttachments.id, options.afterId) : undefined,
      lt(conversationAttachments.createdAt, now - CONVERSATION_LIMITS.orphanAttachmentSeconds),
    ))
    .orderBy(asc(conversationAttachments.id))
    .limit(Math.max(1, Math.min(options.limit ?? SWEEP_BATCH, SWEEP_BATCH)))
    .all();
  let deleted = 0;
  for (const row of rows) {
    // Delete the row first: if it was attached meanwhile, the guard keeps it
    // (and the object); a row gone with its object left behind is harmless.
    const removed = await db.delete(conversationAttachments)
      .where(and(eq(conversationAttachments.id, row.id), isNull(conversationAttachments.messageId)))
      .returning({ id: conversationAttachments.id })
      .catch(() => []);
    if (removed.length === 0) continue;
    await bucket.delete(row.r2Key).catch((error: unknown) => {
      console.error(`[conversations] Orphan attachment ${row.id} object not deleted:`, error instanceof Error ? error.message : "unknown error");
    });
    deleted += 1;
  }
  return { scanned: rows.length, deleted, lastId: rows.at(-1)?.id ?? null };
}

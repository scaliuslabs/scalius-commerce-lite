// Photos in chat-channel threads (migration 0306).
//
// In: a buyer's photo arrives as a reference (the channel's media id, or an
// address). Its message is filed at once, and with it one
// `conversation_channel_photos` row a photo: a leased queue entry until the
// store has fetched it (the API knows how, background/channel-photos.ts), and
// then the photo's record. Only bytes that are a whole still picture are kept
// (`cleanChannelPhoto`: written again without where it was taken), under the
// private prefix every conversation photo lies under. A photo that cannot be
// had is given up after about a day and a half, with a short code staff read
// in words; the provider's address is never shown or linked.
//
// Out: a staff photo leaves as a signed address of this store that lives
// `CHANNEL_PHOTO_LINK.ttlSeconds`. Only a photo staff sent in a public channel
// reply can be read by one, never a buyer's.
//
// Erasing or deleting the customer takes the rows and records a delete of each
// object (customers/customer-erasure.ts); a photo that lands meanwhile finds
// its row gone and is deleted here.
import type { Database } from "@scalius/database/client";
import {
  conversationAttachments,
  conversationChannelMessages,
  conversationChannelPhotos,
  conversationMessages,
  conversations,
} from "@scalius/database/schema";
import { CONVERSATION_LIMITS, conversationAttachmentR2Key } from "@scalius/shared/conversation";
import type { MessagingAttachment, MessagingChannel } from "@scalius/shared/plugins/providers";
import { cleanChannelPhoto } from "@scalius/shared/still-photo";
import { and, asc, eq, or, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { leasedQueue } from "../../utils/leased-queue";
import type { SignedFileKind } from "../../utils/signed-file-link";
import { newConversationAttachmentId } from "./attachments";
import type { ChannelFileView, ConversationAttachmentView } from "./types";

/** A photo's fetch on the queue kernel (utils/leased-queue.ts). */
export const CHANNEL_PHOTO_QUEUE = leasedQueue(conversationChannelPhotos, {
  name: "channel photo",
  states: { waiting: "pending", running: "fetching", retrying: "retrying", done: "kept", givenUp: "given_up" },
  base: "cph",
  /** The app answers and the channel sends its file well inside this, or the run died. */
  leaseSeconds: 2 * 60,
  maxAttempts: 8,
  /** Over a day and a half in all: a token the merchant renews the next morning still brings the photo. */
  backoff: [60, 300, 900, 3_600, 10_800, 28_800, 86_400],
  doneAt: "keptAt",
  errorLength: 200,
});

/** Why a photo was not kept, as its row says it; any other code reads as `unavailable`. */
export class ChannelPhotoError extends Error {
  constructor(
    readonly code: "too_large" | "not_a_photo" | "unavailable",
    /** Asking again cannot change it. */
    readonly final: boolean,
  ) {
    super(code);
    this.name = "ChannelPhotoError";
  }
}

/** What the store asks a channel for: one attachment of one message, through the provider that delivered it. */
export interface ChannelPhotoRequest {
  providerId: string;
  channel: MessagingChannel;
  /** The channel's own message id. */
  messageId: string;
  attachment: MessagingAttachment;
}

/** Reads one photo from its channel, at most `maxBytes`; throws a `ChannelPhotoError` when there is none to have. */
export type ChannelPhotoFetcher = (request: ChannelPhotoRequest, maxBytes: number) => Promise<Uint8Array>;

function attachmentsOf(json: string | null): MessagingAttachment[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry === "object") as MessagingAttachment[] : [];
  } catch {
    return [];
  }
}

/** The text of a line that is only its attachments (`[image]`). */
export const attachmentsOnlyBody = (attachments: ReadonlyArray<{ kind: string }>) => `[${[...new Set(attachments.map(({ kind }) => kind))].join(", ")}]`;

/**
 * The rows of a message's photos, for the batch that files it. `locates`: the
 * provider says where a photo is; without that only one that came with an
 * address can be fetched.
 */
export function planChannelPhotos(db: Database, message: { id: string; conversationId: string; attachments: string | null; locates: boolean }) {
  const rows = attachmentsOf(message.attachments).flatMap((attachment, position) => attachment.kind === "image" && (message.locates || attachment.url)
    ? [{ id: newConversationAttachmentId(), messageId: message.id, conversationId: message.conversationId, position }]
    : []);
  return rows.length > 0 ? [db.insert(conversationChannelPhotos).values(rows)] : [];
}

/**
 * Whether a photo is due: one step each into the two indexes, which are empty
 * on a store without chat photos. Literals, because D1 takes 100 values in the
 * one statement every drain's probe shares.
 */
export function channelPhotoDueProbes(): SQL[] {
  return [
    sql`SELECT 1 FROM ${conversationChannelPhotos} WHERE ${conversationChannelPhotos.status} IN ('pending', 'retrying') AND ${conversationChannelPhotos.nextAttemptAt} <= unixepoch() LIMIT 1`,
    sql`SELECT 1 FROM ${conversationChannelPhotos} WHERE ${conversationChannelPhotos.status} = 'fetching' AND ${conversationChannelPhotos.claimExpiresAt} <= unixepoch() LIMIT 1`,
  ];
}

/** Fetches due photos, oldest first, or those of `messageIds` that are due: at most `limit`, one after another. */
export async function keepChannelPhotos(
  db: Database,
  bucket: R2Bucket | undefined,
  fetchPhoto: ChannelPhotoFetcher,
  options: { limit: number; messageIds?: readonly string[] },
): Promise<{ scanned: number; kept: number; more: boolean }> {
  if (!bucket) return { scanned: 0, kept: 0, more: false };
  const due = await db.select({ id: conversationChannelPhotos.id }).from(conversationChannelPhotos)
    .where(and(or(...CHANNEL_PHOTO_QUEUE.dueBranches()), options.messageIds ? inJsonArray(conversationChannelPhotos.messageId, options.messageIds) : undefined))
    .orderBy(asc(conversationChannelPhotos.nextAttemptAt), asc(conversationChannelPhotos.id))
    .limit(options.limit + 1).all();
  let kept = 0;
  for (const { id } of due.slice(0, options.limit)) {
    if (await keepOne(db, bucket, fetchPhoto, id)) kept += 1;
  }
  return { scanned: Math.min(due.length, options.limit), kept, more: due.length > options.limit };
}

async function keepOne(db: Database, bucket: R2Bucket, fetchPhoto: ChannelPhotoFetcher, id: string): Promise<boolean> {
  const row = eq(conversationChannelPhotos.id, id);
  const [claim] = await CHANNEL_PHOTO_QUEUE.claim(db, row, { alone: true }).returning({
    status: conversationChannelPhotos.status,
    claimId: conversationChannelPhotos.claimId,
    attempts: conversationChannelPhotos.attempts,
    messageId: conversationChannelPhotos.messageId,
    conversationId: conversationChannelPhotos.conversationId,
    position: conversationChannelPhotos.position,
  });
  if (claim?.status !== "fetching") return false;
  const held = CHANNEL_PHOTO_QUEUE.heldBy(claim.claimId!);
  try {
    const message = await db.select({
      providerId: conversationChannelMessages.providerId,
      messageId: conversationChannelMessages.providerMessageId,
      attachments: conversationChannelMessages.attachments,
      channel: conversations.channel,
    }).from(conversationChannelMessages)
      .innerJoin(conversations, eq(conversations.id, conversationChannelMessages.conversationId))
      .where(eq(conversationChannelMessages.messageId, claim.messageId)).get();
    const attachment = attachmentsOf(message?.attachments ?? null)[claim.position];
    if (!message?.messageId || !attachment) throw new ChannelPhotoError("unavailable", true);
    const bytes = await fetchPhoto({ providerId: message.providerId, channel: message.channel as MessagingChannel, messageId: message.messageId, attachment }, CONVERSATION_LIMITS.attachmentBytes);
    if (bytes.byteLength > CONVERSATION_LIMITS.attachmentBytes) throw new ChannelPhotoError("too_large", true);
    // What it is comes from its bytes, never from what the channel, the app or the server called it.
    const photo = cleanChannelPhoto(bytes);
    if (!photo) throw new ChannelPhotoError("not_a_photo", true);
    const key = conversationAttachmentR2Key(claim.conversationId, id);
    await bucket.put(key, photo.bytes, { httpMetadata: { contentType: photo.mediaType } });
    const [written] = await CHANNEL_PHOTO_QUEUE.finish(db, row, held, {
      mediaType: photo.mediaType, sizeBytes: photo.bytes.byteLength, width: photo.width, height: photo.height,
    }).returning({ id: conversationChannelPhotos.id });
    if (written) return true;
    // Its buyer was erased meanwhile (a later run of the same photo wrote the same object, and keeps it).
    if (!await db.select({ id: conversationChannelPhotos.id }).from(conversationChannelPhotos).where(row).get()) await bucket.delete(key);
    return false;
  } catch (error) {
    const known = error instanceof ChannelPhotoError ? error : null;
    const { statement, gaveUp } = CHANNEL_PHOTO_QUEUE.fail(db, row, held, claim.attempts, known?.code ?? "unavailable", { terminal: known?.final === true });
    const [failed] = await statement.returning({ id: conversationChannelPhotos.id });
    // Stored, but its row could not say so: nobody will read it.
    if (failed && gaveUp && !known) await bucket.delete(conversationAttachmentR2Key(claim.conversationId, id)).catch(() => undefined);
    console.warn(JSON.stringify({ event: "channel_photo_not_kept", photoId: id, code: known?.code ?? (error instanceof Error ? error.name : "error"), attempt: claim.attempts, gaveUp }));
    return false;
  }
}

const FAILURES = new Set(["too_large", "not_a_photo"]);

/** What buyers sent with these channel lines: the photos kept, as any photo of the thread, and in words everything else. */
export async function readChannelFiles(db: Database, messageIds: readonly string[]): Promise<Map<string, { photos: ConversationAttachmentView[]; files: ChannelFileView[]; body: string }>> {
  const rows = await db.select({
    messageId: conversationChannelMessages.messageId,
    attachments: conversationChannelMessages.attachments,
    photo: conversationChannelPhotos,
  }).from(conversationChannelMessages)
    .leftJoin(conversationChannelPhotos, eq(conversationChannelPhotos.messageId, conversationChannelMessages.messageId))
    .where(and(inJsonArray(conversationChannelMessages.messageId, messageIds), eq(conversationChannelMessages.direction, "inbound"), sql`${conversationChannelMessages.attachments} IS NOT NULL`))
    .all();
  const byMessage = new Map<string, { attachments: MessagingAttachment[]; photos: Map<number, typeof conversationChannelPhotos.$inferSelect> }>();
  for (const { messageId, attachments, photo } of rows) {
    const entry = byMessage.get(messageId) ?? { attachments: attachmentsOf(attachments), photos: new Map() };
    if (photo) entry.photos.set(photo.position, photo);
    byMessage.set(messageId, entry);
  }
  return new Map([...byMessage].map(([messageId, entry]) => {
    const photos: ConversationAttachmentView[] = [];
    const files: ChannelFileView[] = [];
    entry.attachments.forEach((attachment, position) => {
      const photo = entry.photos.get(position);
      if (photo?.status === "kept") {
        photos.push({ id: photo.id, mediaType: photo.mediaType!, sizeBytes: photo.sizeBytes!, width: photo.width, height: photo.height });
        return;
      }
      const state = !photo ? "on_channel" : photo.status === "given_up" ? "not_kept" : "on_its_way";
      files.push({
        kind: attachment.kind,
        name: typeof attachment.name === "string" && attachment.name ? attachment.name : null,
        state,
        reason: state === "not_kept" ? (FAILURES.has(photo!.lastError ?? "") ? photo!.lastError as "too_large" | "not_a_photo" : "unavailable") : null,
      });
    });
    return [messageId, { photos, files, body: attachmentsOnlyBody(entry.attachments) }];
  }));
}

// ── Out ──

/** The signed address of a staff photo: long enough for a channel that fetches it a little after it took the message. */
export const CHANNEL_PHOTO_LINK: SignedFileKind = { purpose: "channel-photo-link", id: /^att_[A-Za-z0-9_-]{8,64}$/, ttlSeconds: 15 * 60 };

/** The staff photo a signed address names: only one of a public reply that goes out on a chat channel. */
export async function readSentChannelPhoto(db: Database, id: string): Promise<{ r2Key: string; mediaType: string; sizeBytes: number } | null> {
  return await db.select({ r2Key: conversationAttachments.r2Key, mediaType: conversationAttachments.mediaType, sizeBytes: conversationAttachments.sizeBytes })
    .from(conversationAttachments)
    .innerJoin(conversationMessages, eq(conversationMessages.id, conversationAttachments.messageId))
    .innerJoin(conversationChannelMessages, eq(conversationChannelMessages.messageId, conversationAttachments.messageId))
    .where(and(
      eq(conversationAttachments.id, id),
      eq(conversationAttachments.uploaderType, "staff"),
      eq(conversationMessages.visibility, "public"),
      eq(conversationChannelMessages.direction, "outbound"),
    )).get() ?? null;
}

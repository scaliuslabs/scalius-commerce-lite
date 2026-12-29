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
// One chat brings at most `CONVERSATION_LIMITS.chatPhotosPerDay` in 24 hours:
// a stranger can write there without end, and must not fill the storage.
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
import { replyFailureCode } from "../notifications";
import type { ChannelDeliveryView, ChannelFileView, ConversationAttachmentView } from "./types";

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

/** An attachment as its message keeps it; `overLimit`: a photo past the chat's daily limit, never fetched. */
type StoredAttachment = MessagingAttachment & { overLimit?: true };

function attachmentsOf(json: string | null): StoredAttachment[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry === "object") as StoredAttachment[] : [];
  } catch {
    return [];
  }
}

/** The text of a line that is only its attachments (`[image]`). */
export const attachmentsOnlyBody = (attachments: ReadonlyArray<{ kind: string }>) => `[${[...new Set(attachments.map(({ kind }) => kind))].join(", ")}]`;

/** Whether the store can fetch it: the provider says where a photo is, or it came with an address. */
const isFetchable = (attachment: MessagingAttachment, locates: boolean) => attachment.kind === "image" && (locates || attachment.url !== undefined);

/**
 * The message's attachments, its photos past the chat's daily limit marked.
 * Read after the thread's `last_seq` and written with the line that advances
 * it: a message filed meanwhile refuses this one, which counts again, so the
 * limit holds however many pushes arrive at once.
 */
export async function withinDailyPhotos(db: Database, conversationId: string | null, attachments: readonly MessagingAttachment[], locates: boolean): Promise<StoredAttachment[]> {
  if (!attachments.some((attachment) => isFetchable(attachment, locates))) return [...attachments];
  const today = conversationId === null ? [] : await db.select({ id: conversationChannelPhotos.id }).from(conversationChannelPhotos)
    .where(and(eq(conversationChannelPhotos.conversationId, conversationId), sql`${conversationChannelPhotos.createdAt} > unixepoch() - 86400`))
    .limit(CONVERSATION_LIMITS.chatPhotosPerDay).all();
  let room = CONVERSATION_LIMITS.chatPhotosPerDay - today.length;
  return attachments.map((attachment) => isFetchable(attachment, locates) && (room -= 1) < 0 ? { ...attachment, overLimit: true as const } : attachment);
}

/**
 * The rows of a message's photos, for the batch that files it. `locates`: the
 * provider says where a photo is; without that only one that came with an
 * address can be fetched.
 */
export function planChannelPhotos(db: Database, message: { id: string; conversationId: string; attachments: string | null; locates: boolean }) {
  const rows = attachmentsOf(message.attachments).flatMap((attachment, position) => isFetchable(attachment, message.locates) && !attachment.overLimit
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

/** A reply still not out this long after it was written is shown as waiting: a normal send takes a second or two. */
const REPLY_WAITS_AFTER_SECONDS = 60;

interface ChannelLineView {
  photos: ConversationAttachmentView[];
  files: ChannelFileView[];
  /** The body of a line that is only its files; null when it has none. */
  filesBody: string | null;
  delivery: ChannelDeliveryView | null;
}

/**
 * What a thread shows of its channel lines beside their words. A buyer's: the
 * photos kept, as any photo of the thread, and in words everything else. The
 * store's: only one that did not go, and why.
 */
export async function readChannelLines(db: Database, messageIds: readonly string[]): Promise<Map<string, ChannelLineView>> {
  const rows = await db.select({
    messageId: conversationChannelMessages.messageId,
    direction: conversationChannelMessages.direction,
    status: conversationChannelMessages.status,
    failure: conversationChannelMessages.failure,
    createdAt: conversationChannelMessages.createdAt,
    attachments: conversationChannelMessages.attachments,
    photo: conversationChannelPhotos,
  }).from(conversationChannelMessages)
    .leftJoin(conversationChannelPhotos, eq(conversationChannelPhotos.messageId, conversationChannelMessages.messageId))
    .where(and(
      inJsonArray(conversationChannelMessages.messageId, messageIds),
      sql`(${conversationChannelMessages.status} IN ('pending', 'failed') OR ${conversationChannelMessages.attachments} IS NOT NULL)`,
    ))
    .all();
  const lines = new Map<string, ChannelLineView>();
  const byMessage = new Map<string, { attachments: StoredAttachment[]; photos: Map<number, typeof conversationChannelPhotos.$inferSelect> }>();
  for (const { messageId, direction, status, failure, createdAt, attachments, photo } of rows) {
    if (direction === "outbound") {
      const waits = status === "pending" && createdAt < Math.floor(Date.now() / 1000) - REPLY_WAITS_AFTER_SECONDS;
      if (status === "failed" || waits) {
        lines.set(messageId, { photos: [], files: [], filesBody: null, delivery: waits ? { state: "waiting", reason: null } : { state: "failed", reason: replyFailureCode(failure) } });
      }
      continue;
    }
    const entry = byMessage.get(messageId) ?? { attachments: attachmentsOf(attachments), photos: new Map() };
    if (photo) entry.photos.set(photo.position, photo);
    byMessage.set(messageId, entry);
  }
  for (const [messageId, entry] of byMessage) {
    const photos: ConversationAttachmentView[] = [];
    const files: ChannelFileView[] = [];
    entry.attachments.forEach((attachment, position) => {
      const photo = entry.photos.get(position);
      if (photo?.status === "kept") {
        photos.push({ id: photo.id, mediaType: photo.mediaType!, sizeBytes: photo.sizeBytes!, width: photo.width, height: photo.height });
        return;
      }
      const state = attachment.overLimit || photo?.status === "given_up" ? "not_kept" : photo ? "on_its_way" : "on_channel";
      files.push({
        kind: attachment.kind,
        name: typeof attachment.name === "string" && attachment.name ? attachment.name : null,
        state,
        reason: attachment.overLimit ? "daily_limit" : state === "not_kept" ? (FAILURES.has(photo!.lastError ?? "") ? photo!.lastError as "too_large" | "not_a_photo" : "unavailable") : null,
      });
    });
    lines.set(messageId, { photos, files, filesBody: attachmentsOnlyBody(entry.attachments), delivery: null });
  }
  return lines;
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

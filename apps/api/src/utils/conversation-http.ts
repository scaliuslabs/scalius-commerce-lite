// HTTP helpers shared by the buyer and staff conversation routes (Wave A §4.3):
// buyer write limits (C8), image upload checks and private attachment
// serving (C7). Logs carry ids only; bodies, contacts and receipt proof never
// reach a log line, a URL or a limiter key in clear.

import type { Context } from "hono";
import { CONVERSATION_LIMITS } from "@scalius/shared/conversation";
import { cleanStillPhoto, type StillPhoto } from "@scalius/shared/still-photo";
import { ValidationError } from "./api-error";
import { requireWithinRateLimit } from "./rate-limit";

/**
 * Every buyer write (post, start a thread, upload, submit a case) passes
 * RL_STRICT per buyer (customer or receipt order); the route class adds the
 * per-address budget (runtime/route-limits.ts). A missing binding fails
 * closed (ServiceUnavailableError).
 */
export async function enforceBuyerWriteLimits(
  c: Context<{ Bindings: Env }>,
  purpose: string,
  buyer: { customerId: string } | { orderId: string },
): Promise<void> {
  const subject = "customerId" in buyer ? `customer:${buyer.customerId}` : `receipt:${buyer.orderId}`;
  await requireWithinRateLimit(c.env, "RL_STRICT", `conversation:${purpose}`, subject, "You're sending too quickly. Please wait a moment and try again.");
}

/** Multipart framing on top of the 5 MiB file. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** The upload form (read once; Hono caches it for the validator). Rejects oversized bodies before parsing. */
export async function readAttachmentForm(c: Context<{ Bindings: Env }>): Promise<FormData> {
  const declaredLength = Number(c.req.header("content-length") ?? "0");
  if (declaredLength > CONVERSATION_LIMITS.attachmentBytes + MULTIPART_OVERHEAD_BYTES) {
    throw new ValidationError("Images must be 5 MB or smaller.");
  }
  try {
    return await c.req.formData();
  } catch {
    throw new ValidationError("Upload one image as multipart form data.");
  }
}

/** A text field of the upload form (thread or order id), never a file. */
export function formText(form: FormData, name: string): string | null {
  const value = form.get(name);
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : null;
}

/**
 * Reads one multipart `file`: a still photo the browser scaled and re-encoded
 * (the dashboard composer and the storefront form do this before upload; no
 * Worker re-encodes images). What it is comes from its bytes, never from the
 * declared type, and what is stored holds only the picture (`still-photo.ts`).
 */
export async function readAttachmentImage(form: FormData): Promise<StillPhoto> {
  const file = form.get("file");
  if (!file || typeof file === "string") throw new ValidationError("Choose an image to upload.");
  if (file.size < 1 || file.size > CONVERSATION_LIMITS.attachmentBytes) {
    throw new ValidationError("Images must be 5 MB or smaller.");
  }
  const photo = cleanStillPhoto(new Uint8Array(await file.arrayBuffer()));
  if (!photo) {
    throw new ValidationError("This photo can't be read. Choose a JPEG, PNG or WebP photo, or take a screenshot of it and send that.");
  }
  return photo;
}

/** Streams a private attachment after the caller's access check. Never cached, never sniffed. */
export async function serveConversationAttachment(
  env: Env,
  attachment: { r2Key: string; mediaType: string; sizeBytes: number },
): Promise<Response> {
  const object = await env.BUCKET.get(attachment.r2Key);
  if (!object || !("body" in object) || !object.body) {
    return new Response(JSON.stringify({ success: false, error: { code: "not_found", message: "Attachment not found" } }), {
      status: 404,
      headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
    });
  }
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": attachment.mediaType,
      "Content-Length": String(attachment.sizeBytes),
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-site",
    },
  });
}

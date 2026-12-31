// Photos staff attach to a message. They go to the store's Files as the
// connection: started and finished with the store's own tools, the bytes sent
// beside them. The model gets their media ids, never the picture.
import type { ToolOutcome } from "./agent";
import { MEDIA_POLICY, normalizeMediaMimeType, validateMediaFileMetadata } from "@scalius/shared/media-policy";

export type AttachedPhoto = { mediaId: string; filename: string };

/** The two ways to the store an upload needs: a store tool, and the raw bytes of one part. */
export type PhotoStore = {
  callTool: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolOutcome>;
  sendPart: (sessionId: string, part: number, bytes: Blob, signal: AbortSignal) => Promise<Response>;
};

export const MAX_PHOTOS = 10;
export const PHOTO_ACCEPT = Object.entries(MEDIA_POLICY)
  .filter(([, policy]) => policy.kind === "image")
  .map(([mimeType]) => mimeType)
  .join(",");

const PHOTOS_MARK = "\n\n[Attached photos, already uploaded to the store's Files] ";

/** Why the store would refuse this file as a photo, or null when it takes it. */
export function photoProblem(file: { name: string; type: string; size: number }): string | null {
  const mimeType = normalizeMediaMimeType(file.type);
  if (!mimeType || MEDIA_POLICY[mimeType].kind !== "image") return `${file.name}: use a JPEG, PNG, WebP, GIF or AVIF photo.`;
  const checked = validateMediaFileMetadata({ filename: file.name, mimeType, size: file.size, expectedKind: "image" });
  return checked.ok ? null : `${file.name}: ${checked.error}.`;
}

/** The message as the model reads it and the chat saves it: the words, then the photos' ids. */
export function withPhotos(text: string, photos: AttachedPhoto[]): string {
  return photos.length === 0 ? text : `${text}${PHOTOS_MARK}${JSON.stringify(photos)}`;
}

/** The words and the photos of a message made by withPhotos. */
export function splitPhotos(content: string): { text: string; photos: AttachedPhoto[] } {
  const at = content.lastIndexOf(PHOTOS_MARK);
  if (at === -1) return { text: content, photos: [] };
  try {
    return { text: content.slice(0, at), photos: JSON.parse(content.slice(at + PHOTOS_MARK.length)) as AttachedPhoto[] };
  } catch {
    return { text: content, photos: [] };
  }
}

type Answer<T> = { data?: T; error?: { code?: string; message?: string } };

function refusal(error: Answer<unknown>["error"], fallback: string): Error {
  return new Error(error?.code === "operation_forbidden" || error?.code === "operation_not_found"
    ? "this connection may not add photos. It needs Everyday tasks or Full access, and your permission to upload files."
    : error?.message ?? fallback);
}

/** Uploads one photo; a failed or stopped upload is taken back, so no half file stays. */
export async function uploadPhoto(file: File, store: PhotoStore, signal: AbortSignal): Promise<AttachedPhoto> {
  async function run<T>(step: "initiate" | "complete" | "abort", input: Record<string, unknown>, stop = signal): Promise<T> {
    const outcome = await store.callTool("scalius_write", { operationId: `dashboard.media.upload_${step}`, input }, stop);
    let answer: Answer<T> = {};
    try {
      answer = JSON.parse(outcome.text) as Answer<T>;
    } catch {
      // Not JSON: the text itself says what went wrong.
    }
    if (outcome.isError || !answer.data) throw refusal(answer.error, outcome.text);
    return answer.data;
  }

  let sessionId: string | undefined;
  try {
    const { session } = await run<{ session: { id: string; expectedParts: number; partSize: number } }>("initiate", {
      body: { filename: file.name, mimeType: normalizeMediaMimeType(file.type), size: file.size },
    });
    sessionId = session.id;
    for (let part = 1; part <= session.expectedParts; part += 1) {
      const response = await store.sendPart(session.id, part, file.slice((part - 1) * session.partSize, part * session.partSize), signal);
      if (!response.ok) throw refusal((await response.json().catch(() => ({})) as Answer<unknown>).error, `the store refused it (HTTP ${response.status}).`);
    }
    const done = await run<{ file: { id: string } }>("complete", { path: { id: session.id } });
    return { mediaId: done.file.id, filename: file.name };
  } catch (error) {
    if (sessionId) await run("abort", { path: { id: sessionId } }, new AbortController().signal).catch(() => undefined);
    throw error;
  }
}

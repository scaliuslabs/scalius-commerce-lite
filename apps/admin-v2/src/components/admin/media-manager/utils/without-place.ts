import { normalizeMediaMimeType } from "@scalius/shared/media-policy";
import { mp4PlaceBoxes, photoWithoutPlace } from "@scalius/shared/photo-place";

const PHOTOS = new Set(["image/jpeg", "image/png", "image/webp"]);

/**
 * The file as the shop publishes it: the same photo or film without what says
 * where, when and with what it was taken. Its parts are pieces of the file the
 * merchant chose, so nothing of it stays in memory while it is sent, and the
 * same file always gives the same bytes: a retry goes on where it stopped.
 */
export async function withoutPlace(file: File): Promise<File> {
  const type = normalizeMediaMimeType(file.type);
  const made = (pieces: BlobPart[]) => new File(pieces, file.name, { type: file.type });
  if (type === "video/mp4") {
    const names = await mp4PlaceBoxes(file.size, async (from, to) => new Uint8Array(await file.slice(from, to).arrayBuffer()));
    if (!names.length) return file;
    return made([...names.flatMap((at, index) => [file.slice(index ? names[index - 1]! + 4 : 0, at), "free"]), file.slice(names.at(-1)! + 4)]);
  }
  if (!type || !PHOTOS.has(type)) return file;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const parts = photoWithoutPlace(bytes);
  if (parts.length === 1 && parts[0]!.byteLength === file.size) return file;
  return made(parts.map((part) => part.buffer === bytes.buffer ? file.slice(part.byteOffset, part.byteOffset + part.byteLength) : part));
}

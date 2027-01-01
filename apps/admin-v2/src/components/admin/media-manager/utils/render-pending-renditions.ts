import { classifyAdminError } from "~/lib/admin-api-error";
import { MediaApiClient } from "../api";
import { mediaVariantWidths } from "@scalius/shared/media-variants";
import { encodeMediaVariants, measurePhoto } from "./media-variants";
import { measuredWidth, type MeasuredPhoto } from "./photo-measure";

/** Candidate rows read per page. */
const PAGE_SIZE = 20;
/** Most pages one pass reads, so a long tail of images that never encode cannot make it scan forever. */
const MAX_PAGES = 25;

/** Photos this page tried and could not make smaller: nobody waits for them any more. A reload tries them again. */
export const failedHere = new Set<string>();
/** Photos a pass of this page has in hand or has done: the merchant's press and the background share the work, never do it twice. */
export const takenHere = new Set<string>();
/** Sent on the window after every background pass that moved on. */
export const PASS_EVENT = "scalius:photos-made-smaller";

export interface RenditionPassOptions {
  /** Most images this pass renders, measures or attempts. */
  limit: number;
  /** "renditions" leaves images that only need measuring to the background: a merchant sees no difference on them. */
  only?: "renditions";
  /**
   * Images uploaded less than this long ago are left to their own upload,
   * whose browser saves the renditions seconds after the file arrives.
   */
  minAgeMs?: number;
  /** Ids that failed earlier on this page; a pass never retries them. Failures are added to it, unless the connection broke. */
  skip: Set<string>;
  /** Checked before every image; true ends the pass. */
  shouldStop?: () => boolean;
  /** Awaited after every image so the page stays responsive. */
  pause?: () => Promise<void>;
  onImage?: (outcome: "rendered" | "failed") => void;
  now?: () => number;
}

export interface RenditionPassResult {
  rendered: number;
  failed: number;
  /** Pending images remain that this pass did not attempt. */
  more: boolean;
}

/** Encodes an image's renditions from its original and saves them with what was measured on it. */
async function render(id: string): Promise<void> {
  const variants = await encodeMediaVariants(await MediaApiClient.fetchOriginal(id));
  if (!variants) throw new Error("WebP encoding unavailable");
  await MediaApiClient.saveVariants(id, variants);
}

/** Measures an image that has its renditions, on a small one of them: its original is never read. */
export async function measureStored(id: string, variantWidth: number): Promise<MeasuredPhoto> {
  const measured = await measurePhoto(await MediaApiClient.fetchRendition(id, measuredWidth(mediaVariantWidths(variantWidth))));
  if (!measured) throw new Error("Image decoding unavailable");
  return measured;
}

/**
 * Renders the WebP ladder, in this browser, for still images that publish only
 * their original (agent and URL-import uploads, anything uploaded before
 * renditions existed): it downloads each original, encodes it with the same
 * pipeline as a dashboard upload and saves the result. After them come images
 * whose ground or focus point nobody measured (uploaded by the CLI, or before
 * these existed): those are only measured. The pending state is the server's
 * own (`variant_width`, `ground` or `focus_x` is NULL), so a pass is idempotent and any tab
 * can pick up where another stopped; a failure never throws.
 */
export async function renderPendingRenditions(options: RenditionPassOptions): Promise<RenditionPassResult> {
  const { limit, only, minAgeMs = 0, skip, shouldStop, pause, onImage, now = Date.now } = options;
  let rendered = 0;
  let failed = 0;
  let more = false;
  let cursor: string | undefined;
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const page = await MediaApiClient.fetchFilesMissingVariants(cursor, PAGE_SIZE, only);
    for (const file of page.files) {
      if (skip.has(file.id) || takenHere.has(file.id)) continue;
      if (minAgeMs > 0 && file.createdAt && now() - file.createdAt.getTime() < minAgeMs) {
        more = true;
        continue;
      }
      if (rendered + failed >= limit || shouldStop?.()) return { rendered, failed, more: true };
      takenHere.add(file.id);
      try {
        if (file.variantWidth) await MediaApiClient.saveMeasured(file.id, await measureStored(file.id, file.variantWidth));
        else await render(file.id);
        rendered += 1;
        onImage?.("rendered");
      } catch (error) {
        takenHere.delete(file.id);
        // No photo's fault: it waits, with those behind it, for a later pass.
        if (classifyAdminError(error) === "network") return { rendered, failed, more: true };
        skip.add(file.id);
        failed += 1;
        onImage?.("failed");
      }
      await pause?.();
    }
    if (!page.pagination.hasMore || !page.pagination.nextCursor) return { rendered, failed, more };
    cursor = page.pagination.nextCursor;
  }
  return { rendered, failed, more: true };
}

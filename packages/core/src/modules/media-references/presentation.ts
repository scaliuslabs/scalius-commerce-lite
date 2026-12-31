import { media } from "@scalius/database/schema";
import { MEDIA_FOCUS_NEAR_MIDDLE, type MediaGround, type MediaMark } from "@scalius/shared/media-variants";
import { sql, type SQLWrapper } from "drizzle-orm";
import { storedObjectKeyUrl } from "../../integrations/storage";

/**
 * SQL for a photo's mark, what its published address says of it: the ground, then the focus point unless it is the
 * middle (`white`, `scene,50,18`); NULL while nobody measured the ground. `photo` is the media table, an alias of it,
 * or the name raw SQL gives it.
 */
export function mediaMarkSql(photo: Record<"ground" | "focusX" | "focusY", SQLWrapper> | string = media) {
    const [ground, x, y] = typeof photo === "string"
        ? ["ground", "focus_x", "focus_y"].map((column) => sql.raw(`"${photo}"."${column}"`))
        : [photo.ground, photo.focusX, photo.focusY];
    const near = sql.raw(String(MEDIA_FOCUS_NEAR_MIDDLE));
    return sql<MediaMark | null>`(${ground} || CASE WHEN abs(${x} - 50) > ${near} OR abs(${y} - 50) > ${near} THEN ',' || ${x} || ',' || ${y} ELSE '' END)`;
}

/**
 * SQL for the storage key a (left-joined) media row is published as: its
 * largest rendition when one exists, with its mark once measured
 * (`media/<id>.<ext>/1600.webp#white`), else the original. Pass the result to
 * storedObjectKeyUrl(); it is NULL when the join found no media.
 */
export function publishedMediaObjectKey() {
    return sql<string | null>`CASE WHEN ${media.variantWidth} IS NULL THEN ${media.objectKey} ELSE ${media.objectKey} || '/' || ${media.variantWidth} || '.webp' || coalesce('#' || ${mediaMarkSql()}, '') END`;
}

type PosterStatus = "ready" | "trashed" | "deleting" | "deleted";

export type MediaPosterProjection = {
    posterObjectKey: string | null;
    posterVariantWidth: number | null;
    posterKind: "image" | "video" | null;
    posterStatus: PosterStatus | null;
};

/**
 * Converts storage keys into current public URLs without leaking the joined
 * poster columns into the media response. Staff read what lies behind the thing
 * on the photo and its focus point (`automatic` until the merchant moves it) as
 * fields; the store's own pages read them in the address. Null while nobody measured them. Trashed
 * poster images remain usable for retained references; deletion claims fail
 * closed to the neutral video placeholder.
 */
export function presentMediaProjection<
    T extends { id: string; objectKey: string; variantWidth?: number | null; ground?: MediaGround | null; focusX?: number | null; focusY?: number | null; focusSet?: boolean } & MediaPosterProjection,
>(row: T) {
    const {
        posterObjectKey,
        posterVariantWidth,
        posterKind,
        posterStatus,
        ground,
        focusX,
        focusY,
        focusSet,
        ...mediaRow
    } = row;
    const posterIsUsable = posterKind === "image"
        && (posterStatus === "ready" || posterStatus === "trashed")
        && Boolean(posterObjectKey);
    const resolvedPosterUrl = posterIsUsable
        ? storedObjectKeyUrl(posterObjectKey, { variantWidth: posterVariantWidth, source: `poster of media ${row.id}` })
        : null;

    return {
        ...mediaRow,
        ground: ground ?? null,
        focus: focusX == null || focusY == null ? null : { x: focusX, y: focusY, automatic: !focusSet },
        // Staff still see a row whose stored key cannot be published (to replace or delete it), without a URL.
        url: storedObjectKeyUrl(row.objectKey, { variantWidth: row.variantWidth, source: `media ${row.id}` }) ?? "",
        // A missing storage base must not turn an internal object key into a
        // browser URL. The admin uses its neutral video placeholder instead.
        posterUrl: resolvedPosterUrl?.startsWith(posterObjectKey!) ? null : resolvedPosterUrl,
    };
}

// Long text read and edited in parts. Offsets, counts and totals are
// characters (code points), the way SQL `substr` and `length` count: a
// JavaScript string index counts an emoji as two, so an offset made from
// `.length` skips text after one and an edit lands beside its place.
import { sql, type SQLWrapper } from "drizzle-orm";

export interface TextChunk {
    value: string;
    totalCharacters: number;
    offset: number;
    /** Where the next part starts, or null after the last one. */
    nextOffset: number | null;
    isNull: boolean;
}

/** The select columns of one part of a text column; {@link textChunk} reads the row. */
export function textChunkColumns(column: SQLWrapper, offset: number, maxCharacters: number) {
    return {
        value: sql<string>`substr(coalesce(${column}, ''), ${offset + 1}, ${maxCharacters})`,
        totalCharacters: sql<number>`length(coalesce(${column}, ''))`,
        isNull: sql<number>`CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END`,
    };
}

export function textChunk(
    row: { value: string | null; totalCharacters: number | null; isNull: number | null } | undefined,
    offset: number,
): TextChunk {
    const value = row?.value ?? "";
    const totalCharacters = Number(row?.totalCharacters ?? 0);
    const end = offset + Array.from(value).length;
    return { value, totalCharacters, offset, nextOffset: end < totalCharacters ? end : null, isNull: Boolean(row?.isNull) };
}

/** `text` with `deleteCount` characters at `offset` replaced by `value`, or null when the range is outside the text. */
export function replaceTextRange(text: string, offset: number, deleteCount: number, value: string): string | null {
    const characters = Array.from(text);
    if (offset + deleteCount > characters.length) return null;
    return characters.slice(0, offset).join("") + value + characters.slice(offset + deleteCount).join("");
}

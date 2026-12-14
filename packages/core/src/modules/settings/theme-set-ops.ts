// Partial theme edits: a few values set by JSON Pointer (RFC 6901) on a copy
// of the draft. The result is saved exactly as a whole-document save is, so
// these rules only place the values; the theme's own validation judges them.
import { ValidationError } from "@scalius/core/errors";

/** One value to set: where (an RFC 6901 pointer such as `/tokens/colors/primary`) and what (any JSON). */
export interface ThemeSetOp {
  path: string;
  value: unknown;
}

/** The most values one partial edit sets. */
export const THEME_SET_OPS_MAX = 50;

/** Segments that would reach an object's prototype rather than a theme value. */
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;

function refuse(index: number, path: string, why: string): never {
  throw new ValidationError(`set.${index}.path "${path.slice(0, 200)}" ${why}`, { field: `set.${index}.path` });
}

/** The pointer's unescaped segments (`~1` is `/`, `~0` is `~`); null when it is not a pointer to a value inside the document. */
function pointerSegments(path: string): string[] | null {
  if (!path.startsWith("/")) return null;
  const segments: string[] = [];
  for (const raw of path.slice(1).split("/")) {
    if (/~(?![01])/.test(raw)) return null;
    segments.push(raw.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  return segments;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Sets each value in `document` in order (it is changed in place: pass a copy).
 * The path must exist up to its parent. An object parent sets or adds the key;
 * an array parent takes an existing index (replacing that item) or `-` (adding
 * one at the end), as the last segment only. Anything else is refused with a
 * ValidationError naming `set.<i>.path`.
 */
export function applyThemeSetOps<T>(document: T, ops: readonly ThemeSetOp[]): T {
  if (ops.length === 0 || ops.length > THEME_SET_OPS_MAX) {
    throw new ValidationError(`Set between 1 and ${THEME_SET_OPS_MAX} values.`, { field: "set" });
  }
  ops.forEach(({ path, value }, index) => {
    if (value === undefined) throw new ValidationError(`set.${index}.value is required (any JSON value).`, { field: `set.${index}.value` });
    const segments = pointerSegments(path);
    if (!segments) refuse(index, path, "is not a JSON Pointer to a value inside the theme (such as /tokens/colors/primary).");
    if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) refuse(index, path, "names a segment the theme cannot hold.");
    let parent: unknown = document;
    for (const segment of segments.slice(0, -1)) {
      if (Array.isArray(parent) && ARRAY_INDEX.test(segment) && Number(segment) < parent.length) {
        parent = parent[Number(segment)];
      } else if (isRecord(parent) && Object.hasOwn(parent, segment)) {
        parent = parent[segment];
      } else {
        refuse(index, path, "is not in the theme: every segment before the last must already exist.");
      }
    }
    const last = segments.at(-1)!;
    const copy = structuredClone(value);
    if (Array.isArray(parent)) {
      if (last === "-") parent.push(copy);
      else if (ARRAY_INDEX.test(last) && Number(last) < parent.length) parent[Number(last)] = copy;
      else refuse(index, path, "ends at a list: name an existing index or - to add at the end.");
    } else if (isRecord(parent)) {
      parent[last] = copy;
    } else {
      refuse(index, path, "is not in the theme: its parent is not an object or a list.");
    }
  });
  return document;
}

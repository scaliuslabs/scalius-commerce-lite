// PostgreSQL stores no text with a NUL character and SQLite does, so a value
// with one would be saved on some stores and break them when they move. Every
// route refuses it in its address and its JSON body, naming the field
// (openapi/route.ts puts this first in each route's middleware). A value that
// arrives another way (a form, an import, an app's own store) is refused by
// the database adapters (packages/database errors.ts), without a field.
import type { MiddlewareHandler } from "hono";
import { ValidationError } from "./api-error";
import { NUL_MESSAGE } from "./api-response";
import { validationMessage } from "./request-validation-error";

type FieldPath = Array<string | number>;

const NUL = "\u0000";
const JSON_CONTENT_TYPE = /^application\/([a-z-.]+\+)?json/i;

/** The path of the first text (or name) with a NUL character in a parsed JSON value. */
function nulPath(value: unknown): FieldPath | null {
  // A list of what is left to read, not recursion: a body may nest as deep as its bytes allow.
  const left: Array<{ value: unknown; path: FieldPath }> = [{ value, path: [] }];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { value: current, path } = next;
    if (typeof current === "string" && current.includes(NUL)) return path;
    if (typeof current !== "object" || current === null) continue;
    for (const [key, item] of Object.entries(current)) {
      if (key.includes(NUL)) return [...path, key.replaceAll(NUL, "")];
      left.push({ value: item, path: [...path, Array.isArray(current) ? Number(key) : key] });
    }
  }
  return null;
}

export const refuseNulCharacters: MiddlewareHandler = async (c, next) => {
  let path: FieldPath | null = null;
  if (c.req.url.includes("%00")) {
    const named = [...Object.entries(c.req.param()), ...new URL(c.req.url).searchParams].find((pair) => pair.some((part) => String(part).includes(NUL)));
    path = named ? [named[0].replaceAll(NUL, "")] : null;
  }
  if (path === null && JSON_CONTENT_TYPE.test(c.req.header("content-type") ?? "")) {
    // Hono keeps the text, and the route's validator parses it. In JSON a NUL character is always this escape.
    const text = await c.req.text();
    if (text.includes("\\u0000")) {
      try {
        path = nulPath(JSON.parse(text));
      } catch {
        // Malformed: the route's own validator answers it.
      }
    }
  }
  if (path !== null) {
    const issues = [{ code: "custom", path, message: NUL_MESSAGE }];
    throw new ValidationError(validationMessage(issues), { issues });
  }
  await next();
};

import { translate } from "~/i18n";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { AdminApiResponseError } from "./admin-api-error";

/** One rejected field from an API validation error, with merchant-readable text. */
export interface ApiFieldIssue {
  /** Dotted body path, e.g. `email` or `sources.0`. */
  path: string;
  message: string;
}

interface ZodIssueLike {
  path?: unknown;
  code?: unknown;
  message?: unknown;
  origin?: unknown;
  format?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  expected?: unknown;
  input?: unknown;
}

// zod's built-in messages ("Invalid input: expected number…", "Too small: …")
// are developer text; API-authored messages ("Name is required") are kept.
const ZOD_DEFAULT = /^(Invalid|Too (small|big)|Expected|Unrecognized|Required$)/;

function friendly(issue: ZodIssueLike): string {
  const t = (key: keyof typeof fieldErrorMessages.en, vars?: Record<string, string | number>) =>
    translate(fieldErrorMessages, key, vars);
  // A field the route does not take: the dashboard's own words, in its language.
  if (issue.code === "unrecognized_keys") return t("unknownField");
  const own = typeof issue.message === "string" ? issue.message.trim() : "";
  if (own && !ZOD_DEFAULT.test(own)) return own;
  const min = typeof issue.minimum === "number" ? issue.minimum : null;
  const max = typeof issue.maximum === "number" ? issue.maximum : null;
  switch (issue.code) {
    case "too_small":
      if (issue.origin === "string") return min !== null && min > 1 ? t("minLength", { count: min }) : t("required");
      if (issue.origin === "array" || issue.origin === "set") return t("pickOne");
      return min !== null ? t("atLeast", { min }) : t("invalid");
    case "too_big":
      if (issue.origin === "string") return max !== null ? t("maxLength", { count: max }) : t("tooLong");
      if (issue.origin === "array" || issue.origin === "set") return t("tooMany");
      // A whole number's own limit, which no person set: "9007199254740991 or less" helps nobody.
      if (max === Number.MAX_SAFE_INTEGER) return t("tooLarge");
      return max !== null ? t("atMost", { max }) : t("invalid");
    case "invalid_format":
      if (issue.format === "email") return t("email");
      if (issue.format === "url") return t("url");
      return t("invalid");
    case "invalid_type":
      if (issue.message === "Required" || /received undefined/.test(own) || ("input" in issue && issue.input === undefined)) return t("required");
      if (issue.expected === "int") return t("wholeNumber");
      return issue.expected === "number" ? t("number") : t("invalid");
    default:
      return t("invalid");
  }
}

// A form's own rules say the same: where a schema names no words, zod's would be shown ("Invalid input:
// expected number, received NaN"), in English in every language. The save bar and every request load this
// file, so each form has it; set as in zod-no-eval.ts, without downloading zod for it.
const page = globalThis as typeof globalThis & { __zod_globalConfig?: { customError?: (issue: ZodIssueLike) => string } };
Object.assign((page.__zod_globalConfig ??= {}), { customError: friendly });

function toPath(path: unknown): string | null {
  if (typeof path === "string") return path.trim() || null;
  if (!Array.isArray(path)) return null;
  return path.map(String).join(".");
}

function fromIssues(value: unknown): ApiFieldIssue[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const issues = value.flatMap((item: ZodIssueLike) => {
    const path = item && typeof item === "object" ? toPath(item.path) : null;
    if (path === null) return [];
    const issue = { path, message: friendly(item) };
    // One line per field and problem, however many times the API names it.
    const key = `${issue.path}\u0000${issue.message}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [issue];
  });
  return issues.length ? issues : null;
}

/** A field problem shown away from its field: the field's path, then the problem. */
export function issueLine(issue: ApiFieldIssue): string {
  return issue.path ? `${issue.path}: ${issue.message}` : issue.message;
}

/**
 * Field-level problems in an API rejection, or null when the error isn't about
 * specific fields. Understands the shapes our API returns for a 400:
 * - request validation: `{ error: { name: "ZodError", message: "<JSON issue list>" } }`
 * - service validation: `ValidationError(message, { field })` → `details.field`
 * - service validation: `ValidationError(message, { issues })` or a bare issue
 *   list (`[{ path: "brand.logo", message }]`, the theme draft), with array or
 *   dotted string paths
 */
export function readApiFieldIssues(error: unknown): ApiFieldIssue[] | null {
  if (!(error instanceof AdminApiResponseError) || (error.status !== 400 && error.status !== 422)) return null;
  const message = error.message.trim();
  if (message.startsWith("[")) {
    try {
      const parsed = fromIssues(JSON.parse(message));
      if (parsed) return parsed;
    } catch {
      // Not an issue list; fall through.
    }
  }
  if (Array.isArray(error.details)) {
    const listed = fromIssues(error.details);
    if (listed) return listed;
  }
  const details = error.details as { field?: unknown; issues?: unknown } | undefined;
  if (details && typeof details === "object") {
    const listed = fromIssues(details.issues);
    if (listed) return listed;
    if (typeof details.field === "string" && details.field) {
      return [{ path: details.field, message }];
    }
  }
  return null;
}

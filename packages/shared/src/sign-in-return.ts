// Where a finished sign-in may go: a page of this dashboard, named by `?next=`
// on the sign-in page and by `return` on an identity handoff. Only a path
// inside the dashboard is ever followed: never another origin, however it is
// spelled (absolute, protocol-relative `//host`, backslashes browsers read as
// slashes, or any of these percent-encoded), so neither parameter can be used
// to send someone elsewhere. The dashboard and the API Worker ask the same check.

/** The pages sign-in may return to (the sign-in pages themselves are not among them). */
const RETURN_ROOTS = ["/admin", "/app-screen", "/connect", "/device", "/scanner", "/invoices", "/invoice"] as const;
const MAX_RETURN_LENGTH = 2_048;
/** A stand-in origin to parse against: a parsed path that leaves it named another origin. */
const PROBE_ORIGIN = "https://dashboard.invalid";

function decodedForms(value: string): string[] {
  const forms = [value];
  let current = value;
  // Twice: a path encoded twice must not decode into `//host` later.
  for (let round = 0; round < 2; round += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      forms.push(next);
      current = next;
    } catch {
      return [];
    }
  }
  return forms;
}

/**
 * A dashboard path sign-in may return to (`/admin/orders/1001?tab=notes`), or
 * null for anything else: a URL, `//host`, a backslash, a control character,
 * an encoded form of any of them, or a path outside the dashboard's pages.
 */
export function signInReturnPath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > MAX_RETURN_LENGTH) return null;
  const forms = decodedForms(raw);
  if (forms.length === 0) return null;
  for (const form of forms) {
    if (!form.startsWith("/") || form.startsWith("//") || form.includes("\\")) return null;
    // Control and Unicode format characters (a browser strips tabs and newlines from a URL).
    if (/[\p{Cc}\p{Cf}]/u.test(form)) return null;
  }
  let url: URL;
  try {
    url = new URL(raw, PROBE_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PROBE_ORIGIN) return null;
  const path = url.pathname;
  if (!RETURN_ROOTS.some((root) => path === root || path.startsWith(`${root}/`))) return null;
  return `${path}${url.search}${url.hash}`;
}

/**
 * Why an identity handoff did not sign somebody in, as the sign-in page is told (`?refused=`):
 *
 *  - `expired`: the link ran out, was used, or is older than the last revoke of the person;
 *  - `suspended`: the person is suspended by the store's own team;
 *  - `unavailable`: the store could not answer just now;
 *  - `failed`: everything else. Which, only the log and the audit row say.
 */
export const HANDOFF_REFUSALS = ["expired", "suspended", "unavailable", "failed"] as const;
export type HandoffRefusal = (typeof HANDOFF_REFUSALS)[number];

export function handoffRefusal(raw: unknown): HandoffRefusal | null {
  return HANDOFF_REFUSALS.find((refusal) => refusal === raw) ?? null;
}

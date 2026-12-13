// URL redirects (0181): an old storefront address that leads to another. A
// product's URL handle change writes one in the same batch as the new handle
// (on unless the merchant unticks "Redirect the old address"), merchants add
// or remove them under Online store -> Navigation -> URL redirects, and apps
// manage them through the stable app API (`url_redirects.*`, write_seo):
// one at a time under each redirect's `revision` (0232), or an import of
// many in one call (`importUrlRedirects`).
//
// The storefront reads one only when a path answers 404
// (`resolveUrlRedirect`, declared on the `rd` dependency), so a page that
// exists never pays for the lookup. Paths are store-relative and have no
// query or fragment; a chain is collapsed on write (old -> older's target), so
// a lookup is always one hop: no redirect leads to an address another
// redirect leads away from. Every write that changes a row advances its
// revision, a re-point by another redirect's write included.
import { trimTrailingCharacter } from "@scalius/shared/text-scan";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { urlRedirects } from "@scalius/database/schema";
import type { BatchItem } from "drizzle-orm/batch";
import { buildBatchGuard, chunkForD1, chunkInsertRowsForD1, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { inJsonArray } from "../../utils/in-json-array";
import { containsText } from "../../utils/text-match";
import { deps } from "../../cache-deps";

/** A path is at most this long (D1's LIKE limit is not involved: lookups are exact). */
export const URL_REDIRECT_PATH_MAX = 255;
/** The dashboard list reads at most this many, newest first. */
export const URL_REDIRECT_LIST_MAX = 500;

/**
 * The store-relative form of a typed address: "/products/old-lamp" from
 * "/products/old-lamp/", "products/old-lamp" or the store's full URL. Null
 * when it can't be one: a query, a fragment, spaces, a backslash, another
 * site's protocol-relative URL, or too long.
 */
export function normalizeRedirectPath(input: string): string | null {
  let value = input.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      return null;
    }
  }
  if (value.startsWith("//") || /[\s\\?#]/.test(value)) return null;
  if (!value.startsWith("/")) value = `/${value}`;
  if (value.length > 1) value = trimTrailingCharacter(value, "/");
  if (value === "/" || value.length > URL_REDIRECT_PATH_MAX) return value === "/" ? "/" : null;
  return value;
}

/** A product page's path for a handle. */
export const productPath = (slug: string) => `/products/${slug}`;

/**
 * The statements that make `fromPath` lead to `toPath`, for the caller's own
 * batch: the new address stops redirecting (it is a page again), every
 * redirect that led to the old address now leads to the new one, then the old
 * address leads to the new one. Order matters: A -> B then B -> A leaves only
 * B -> A, never a loop.
 */
export function buildUrlRedirectStatements(db: Database, fromPath: string, toPath: string): BatchItem<"sqlite">[] {
  if (fromPath === toPath) return [];
  return [
    db.delete(urlRedirects).where(eq(urlRedirects.fromPath, toPath)) as unknown as BatchItem<"sqlite">,
    db.update(urlRedirects)
      .set({ toPath, ...advanced() })
      .where(eq(urlRedirects.toPath, fromPath)) as unknown as BatchItem<"sqlite">,
    upsertRedirect(db, fromPath, toPath) as unknown as BatchItem<"sqlite">,
  ];
}

/** The columns every change of a row sets: its revision advances once. */
const advanced = () => ({ revision: sql`${urlRedirects.revision} + 1`, updatedAt: sql`unixepoch()` });

/** Adds `fromPath` -> `toPath`, or re-points the redirect from `fromPath` (its revision advances only when its target moves). */
function upsertRedirect(db: Database, fromPath: string, toPath: string) {
  return db.insert(urlRedirects)
    .values({ id: newRedirectId(), fromPath, toPath })
    .onConflictDoUpdate({ target: urlRedirects.fromPath, set: { toPath, ...advanced() }, setWhere: ne(urlRedirects.toPath, toPath) });
}

const newRedirectId = () => `rdr_${nanoid(16)}`;

/**
 * Where an address that answered 404 leads, or null. One indexed read on the
 * storefront's not-found path only; cached on `rd`.
 */
export async function resolveUrlRedirect(db: Database, path: string): Promise<string | null> {
  deps.redirects();
  const from = normalizeRedirectPath(path);
  if (!from || from === "/") return null;
  const row = await db.select({ toPath: urlRedirects.toPath }).from(urlRedirects)
    .where(eq(urlRedirects.fromPath, from)).get();
  return row?.toPath ?? null;
}

export interface UrlRedirectView {
  id: string;
  fromPath: string;
  toPath: string;
  /** Advances with every change of the redirect: an update or delete's `expectedRevision`. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

const VIEW_COLUMNS = {
  id: urlRedirects.id,
  fromPath: urlRedirects.fromPath,
  toPath: urlRedirects.toPath,
  revision: urlRedirects.revision,
  createdAt: urlRedirects.createdAt,
  updatedAt: urlRedirects.updatedAt,
};

type RedirectRow = { id: string; fromPath: string; toPath: string; revision: number; createdAt: Date; updatedAt: Date };

const view = (row: RedirectRow): UrlRedirectView => ({
  id: row.id,
  fromPath: row.fromPath,
  toPath: row.toPath,
  revision: row.revision,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The newest redirects (at most 500), optionally those whose paths contain `search`. */
export async function listUrlRedirects(db: Database, input: { search?: string } = {}): Promise<{ redirects: UrlRedirectView[]; truncated: boolean }> {
  const search = input.search?.trim() ?? "";
  const rows = await db.select(VIEW_COLUMNS).from(urlRedirects)
    .where(search ? redirectSearchCondition(search) : undefined)
    .orderBy(desc(urlRedirects.createdAt), desc(urlRedirects.id))
    .limit(URL_REDIRECT_LIST_MAX + 1);
  return { redirects: rows.slice(0, URL_REDIRECT_LIST_MAX).map(view), truncated: rows.length > URL_REDIRECT_LIST_MAX };
}

/** Redirects whose old or new path contains `search` (the dashboard's and the app API's search). */
export function redirectSearchCondition(search: string) {
  return sql`(${containsText(urlRedirects.fromPath, search)} OR ${containsText(urlRedirects.toPath, search)})`;
}

/** The redirects with these ids, in no order. */
export async function getUrlRedirectsByIds(db: Database, ids: readonly string[]): Promise<UrlRedirectView[]> {
  const rows: RedirectRow[] = [];
  for (const chunk of chunkForD1([...new Set(ids)])) {
    rows.push(...await db.select(VIEW_COLUMNS).from(urlRedirects).where(inArray(urlRedirects.id, chunk)));
  }
  return rows.map(view);
}

export async function getUrlRedirect(db: Database, id: string): Promise<UrlRedirectView> {
  const row = await db.select(VIEW_COLUMNS).from(urlRedirects).where(eq(urlRedirects.id, id)).get();
  if (!row) throw new NotFoundError("Redirect not found");
  return view(row);
}

/** The path a typed old address stores as, or a refusal naming the field. */
function fromPathOf(input: string, field = "fromPath"): string {
  const path = normalizeRedirectPath(input);
  if (!path || path === "/") throw new ValidationError("Enter the old address as a path on your store, like /products/old-name.", { field });
  return path;
}

function toPathOf(input: string, field = "toPath"): string {
  const path = normalizeRedirectPath(input);
  if (!path) throw new ValidationError("Enter where it should go as a path on your store, like /products/new-name.", { field });
  return path;
}

/**
 * Adds a redirect a merchant typed. The dashboard re-points an existing
 * redirect from the same address (`replaceExisting`, the default); the app
 * API refuses it (409 with the existing redirect's id) so a change of an
 * existing redirect always goes through its revision.
 */
export async function createUrlRedirect(
  db: Database,
  input: { fromPath: string; toPath: string },
  options: { replaceExisting?: boolean } = {},
): Promise<UrlRedirectView> {
  const fromPath = fromPathOf(input.fromPath);
  const toPath = toPathOf(input.toPath);
  if (fromPath === toPath) throw new ValidationError("The old and new addresses are the same.", { field: "toPath" });
  if (options.replaceExisting === false) {
    const existing = await db.select({ id: urlRedirects.id }).from(urlRedirects).where(eq(urlRedirects.fromPath, fromPath)).get();
    if (existing) {
      throw new ConflictError("This old address already redirects. Change that redirect under its revision instead.", { id: existing.id, field: "fromPath" });
    }
  }
  // One hop always: a target that itself redirects is followed now.
  const onward = await db.select({ toPath: urlRedirects.toPath }).from(urlRedirects).where(eq(urlRedirects.fromPath, toPath)).get();
  const target = onward?.toPath ?? toPath;
  if (target === fromPath) throw new ConflictError("That would send the two addresses to each other. Delete the other redirect first.");
  await db.batch([
    // Redirects that led to the old address follow it to the new one.
    db.update(urlRedirects).set({ toPath: target, ...advanced() }).where(eq(urlRedirects.toPath, fromPath)),
    upsertRedirect(db, fromPath, target),
  ]);
  const row = await db.select(VIEW_COLUMNS).from(urlRedirects).where(eq(urlRedirects.fromPath, fromPath)).get();
  if (!row) throw new NotFoundError("Redirect not found");
  return view(row);
}

function revisionConflict(): ConflictError {
  return new ConflictError("This redirect changed since you read it. Read it again and retry.");
}

/**
 * Changes a redirect's old address and/or where it leads, under the revision
 * read. The target is followed one hop as on create; a new old address takes
 * the redirects that led to it along (as a create does) and is refused (409)
 * when another redirect already leads from it.
 */
export async function updateUrlRedirect(
  db: Database,
  id: string,
  input: { fromPath?: string; toPath?: string },
  options: { expectedRevision: number },
): Promise<UrlRedirectView> {
  const current = await db.select(VIEW_COLUMNS).from(urlRedirects).where(eq(urlRedirects.id, id)).get();
  if (!current) throw new NotFoundError("Redirect not found");
  if (current.revision !== options.expectedRevision) throw revisionConflict();
  const fromPath = input.fromPath === undefined ? current.fromPath : fromPathOf(input.fromPath);
  const toPath = input.toPath === undefined ? current.toPath : toPathOf(input.toPath);
  if (fromPath === toPath) throw new ValidationError("The old and new addresses are the same.", { field: "toPath" });
  const [taken, onward] = await Promise.all([
    fromPath === current.fromPath ? Promise.resolve(undefined)
      : db.select({ id: urlRedirects.id }).from(urlRedirects).where(eq(urlRedirects.fromPath, fromPath)).get(),
    db.select({ toPath: urlRedirects.toPath }).from(urlRedirects)
      .where(and(eq(urlRedirects.fromPath, toPath), ne(urlRedirects.id, id))).get(),
  ]);
  if (taken) throw new ConflictError("Another redirect already leads from this address.", { id: taken.id, field: "fromPath" });
  const target = onward?.toPath ?? toPath;
  if (target === fromPath) throw new ConflictError("That would send the two addresses to each other. Delete the other redirect first.");
  if (fromPath === current.fromPath && target === current.toPath) return view(current);
  try {
    await safeBatch(db, [
      buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${urlRedirects} WHERE ${urlRedirects.id} = ${id} AND ${urlRedirects.revision} = ${options.expectedRevision})`, "URL_REDIRECT_REVISION_CONFLICT"),
      // Redirects that led to the new old address follow it to the target (none when it is unchanged).
      db.update(urlRedirects).set({ toPath: target, ...advanced() })
        .where(and(eq(urlRedirects.toPath, fromPath), ne(urlRedirects.id, id))),
      db.update(urlRedirects).set({ fromPath, toPath: target, ...advanced() }).where(eq(urlRedirects.id, id)),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, "URL_REDIRECT_REVISION_CONFLICT")) throw revisionConflict();
    if (/UNIQUE|unique/.test(`${(error as Error)?.message} ${String((error as { cause?: unknown })?.cause ?? "")}`)) {
      throw new ConflictError("Another redirect already leads from this address.", { field: "fromPath" });
    }
    throw error;
  }
  return getUrlRedirect(db, id);
}

/** Deletes a redirect; with `expectedRevision` (the app API) a redirect changed since is refused (409). */
export async function deleteUrlRedirect(db: Database, id: string, options: { expectedRevision?: number } = {}): Promise<void> {
  const deleted = await db.delete(urlRedirects)
    .where(options.expectedRevision === undefined
      ? eq(urlRedirects.id, id)
      : and(eq(urlRedirects.id, id), eq(urlRedirects.revision, options.expectedRevision)))
    .returning({ id: urlRedirects.id });
  if (deleted.length > 0) return;
  const exists = await db.select({ id: urlRedirects.id }).from(urlRedirects).where(eq(urlRedirects.id, id)).get();
  if (exists) throw revisionConflict();
  throw new NotFoundError("Redirect not found");
}

// ── Import: many redirects in one write ──────────────────────────────────────

/** At most this many redirects per import call. */
export const URL_REDIRECT_IMPORT_MAX = 500;
/** A refusal names at most this many items (the app API's `details.issues`). */
const IMPORT_ISSUE_LIMIT = 20;

export type UrlRedirectImportOutcome = "created" | "updated" | "unchanged";

export interface UrlRedirectImportResult {
  outcome: UrlRedirectImportOutcome;
  id: string;
  revision: number;
}

/**
 * Adds many redirects in one atomic write (an import from another platform),
 * with the rules of a single create applied in list order: each target is
 * followed one hop (through the store's redirects and the items before it),
 * and the redirects that led to an item's old address follow it. An old
 * address that already redirects elsewhere is re-pointed only with
 * `replaceExisting`; one that already leads to the same place is
 * `unchanged`, so an import run again writes nothing. A malformed item (400)
 * or a loop or an existing redirect it may not replace (409) refuses the
 * whole call, naming the items; nothing is written. The import reads twice
 * and writes in chunks of D1's bound parameters, whatever the item count.
 */
export async function importUrlRedirects(
  db: Database,
  items: ReadonlyArray<{ fromPath: string; toPath: string }>,
  options: { replaceExisting: boolean },
): Promise<UrlRedirectImportResult[]> {
  if (items.length > URL_REDIRECT_IMPORT_MAX) {
    throw new ValidationError(`Import at most ${URL_REDIRECT_IMPORT_MAX} redirects per call; send ${items.length} in ${Math.ceil(items.length / URL_REDIRECT_IMPORT_MAX)} calls.`, { field: "redirects" });
  }
  const issues: Array<{ path: Array<string | number>; message: string }> = [];
  const wanted: Array<{ fromPath: string; toPath: string }> = [];
  const seen = new Map<string, number>();
  items.forEach((item, index) => {
    const fromPath = normalizeRedirectPath(item.fromPath);
    const toPath = normalizeRedirectPath(item.toPath);
    if (!fromPath || fromPath === "/") issues.push({ path: ["redirects", index, "fromPath"], message: "Enter the old address as a path on your store, like /products/old-name." });
    else if (seen.has(fromPath)) issues.push({ path: ["redirects", index, "fromPath"], message: `The same old address as item ${seen.get(fromPath)}.` });
    if (!toPath) issues.push({ path: ["redirects", index, "toPath"], message: "Enter where it should go as a path on your store, like /products/new-name." });
    else if (fromPath === toPath) issues.push({ path: ["redirects", index, "toPath"], message: "The old and new addresses are the same." });
    if (fromPath) seen.set(fromPath, index);
    wanted.push({ fromPath: fromPath ?? "", toPath: toPath ?? "" });
  });
  if (issues.length > 0) {
    throw new ValidationError(`${issues.length === 1 ? "An item" : `${issues.length} items`} can't be imported: ${issues[0]!.message}`, { issues: issues.slice(0, IMPORT_ISSUE_LIMIT) });
  }

  // Every stored redirect an item can touch: one leading from an item's old
  // address or target, or leading to an item's old address.
  const froms = wanted.map((item) => item.fromPath);
  const paths = [...new Set([...froms, ...wanted.map((item) => item.toPath)])];
  const stored = await db.select({ id: urlRedirects.id, fromPath: urlRedirects.fromPath, toPath: urlRedirects.toPath }).from(urlRedirects)
    .where(sql`${inJsonArray(urlRedirects.fromPath, paths)} OR ${inJsonArray(urlRedirects.toPath, froms)}`);
  const original = new Map(stored.map((row) => [row.fromPath, row.toPath]));
  const next = new Map(original);
  const outcomes: UrlRedirectImportOutcome[] = [];
  const conflicts: Array<{ path: Array<string | number>; message: string }> = [];
  wanted.forEach(({ fromPath, toPath }, index) => {
    const target = next.get(toPath) ?? toPath;
    if (target === fromPath) {
      conflicts.push({ path: ["redirects", index], message: "That would send two addresses to each other." });
      return;
    }
    const existing = original.get(fromPath);
    if (existing !== undefined && existing !== target && !options.replaceExisting) {
      conflicts.push({ path: ["redirects", index, "fromPath"], message: "This old address already redirects elsewhere; send replaceExisting to re-point it." });
      return;
    }
    outcomes.push(existing === undefined ? "created" : existing === target ? "unchanged" : "updated");
    for (const [from, to] of next) if (to === fromPath) next.set(from, target);
    next.set(fromPath, target);
  });
  if (conflicts.length > 0) {
    // The message names the items too: an app reads a 409's message, not its details.
    const named = conflicts.slice(0, IMPORT_ISSUE_LIMIT).map((issue) => `redirects.${issue.path[1]}: ${issue.message}`);
    throw new ConflictError(
      `${conflicts.length === 1 ? "An item" : `${conflicts.length} items`} can't be imported. ${named.join(" ")}${conflicts.length > named.length ? ` (${conflicts.length - named.length} more)` : ""}`,
      { issues: conflicts.slice(0, IMPORT_ISSUE_LIMIT) },
    );
  }

  const changed = [...next].filter(([from, to]) => original.get(from) !== to)
    .map(([fromPath, toPath]) => ({ id: newRedirectId(), fromPath, toPath }));
  if (changed.length > 0) {
    // One upsert per chunk of D1's bound parameters: new old addresses are added, re-pointed ones advance.
    const upsert = (rows: typeof changed) => db.insert(urlRedirects).values(rows)
      .onConflictDoUpdate({ target: urlRedirects.fromPath, set: { toPath: sql`excluded.to_path`, ...advanced() }, setWhere: sql`${urlRedirects.toPath} <> excluded.to_path` });
    await safeBatch(db, chunkInsertRowsForD1(changed, (row) => upsert([row])).map(upsert) as never);
  }
  const rows = await db.select({ id: urlRedirects.id, fromPath: urlRedirects.fromPath, revision: urlRedirects.revision }).from(urlRedirects)
    .where(inJsonArray(urlRedirects.fromPath, froms));
  const byFrom = new Map(rows.map((row) => [row.fromPath, row]));
  return wanted.map(({ fromPath }, index) => {
    const row = byFrom.get(fromPath);
    if (!row) throw new NotFoundError("Redirect not found");
    return { outcome: outcomes[index]!, id: row.id, revision: row.revision };
  });
}

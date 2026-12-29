// Files a proven person gives an app's own page (`routes.public[].files`,
// packages/plugin-sdk/docs/apps.md, "Files from a page"): the form a public
// route is posted, read, checked and kept before the app runs, which gets them
// as `request.files`. The caller (routes.ts) has proven the person before it
// comes here: not a byte of the form is read for anybody else.
//
// One pipeline keeps them (core's buyer-uploads): typed from their bytes,
// private, counted for the person, the app and the store, swept and erased as
// every upload. A form's fields and files travel together, at most what one
// upload may be, so the store never holds more of a request than it does for
// a file at checkout.
import type { Database } from "@scalius/database/client";
import { dropPageUploads, pageUploadPersonKey, storePageUploads, type GivenFile, type PageFilePerson } from "@scalius/core/modules/buyer-uploads";
import { AppError } from "@scalius/core/errors";
import { pageFileField, type PageFileDeclaration } from "@scalius/shared/plugins/page-files";
import type { PluginFile, PluginFileType } from "@scalius/shared/plugins/uploads";
import { readLimitedBytes } from "@scalius/shared/request-body-limit";
import { BODY_LIMITS } from "../runtime/route-limits";
import { isWithinRateLimit } from "../utils/rate-limit";

/** Forms with files a minute: one person's at one app, one app's, the store's. */
const FORMS_PER_MINUTE = { person: 10, app: 120, store: 240 } as const;

/** A person at one app's page. */
export interface PageFileGiver extends PageFilePerson {
  appId: string;
  route: string;
}

/** Whether this person, this app and the store may take one more form with files now: asked before the form is read. */
export async function withinPageFileRate(env: Env, giver: PageFileGiver): Promise<boolean> {
  const person = await pageUploadPersonKey(env, giver.appId, giver);
  return await isWithinRateLimit(env, "RL_STANDARD", "page-files-person", person, FORMS_PER_MINUTE.person)
    && await isWithinRateLimit(env, "RL_STANDARD", "page-files-app", giver.appId, FORMS_PER_MINUTE.app)
    && await isWithinRateLimit(env, "RL_STANDARD", "page-files-store", "all", FORMS_PER_MINUTE.store);
}

export interface PageForm {
  /** The form's text fields, each its last value. */
  body: Record<string, string>;
  given: Map<string, GivenFile[]>;
}

/**
 * The form, at most what one upload may be on this store; null when it is none. A file under a
 * name the route does not declare is left out, and so is text under a name it
 * does: what stands in `request.files` came through here alone.
 */
export async function readPageForm(request: Request, fields: readonly PageFileDeclaration[]): Promise<PageForm | null> {
  const bytes = await readLimitedBytes(request, BODY_LIMITS.upload());
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return null;
  }
  const names = new Set(fields.map((field) => field.key));
  const body: Record<string, string> = {};
  const given = new Map<string, GivenFile[]>();
  for (const [name, value] of form as unknown as Iterable<[string, string | File]>) {
    if (typeof value === "string") {
      if (!names.has(name)) body[name] = value;
    } else if (names.has(name) && (value.size > 0 || value.name !== "")) {
      // A field nobody filled is sent as an empty file without a name.
      given.set(name, [...given.get(name) ?? [], { filename: value.name, bytes: new Uint8Array(await value.arrayBuffer()) }]);
    }
  }
  return { body, given };
}

/** No file: what a declared field holds when its form brought none. */
export function noPageFiles(fields: readonly PageFileDeclaration[]): Record<string, PluginFile[]> {
  return Object.fromEntries(fields.map((field) => [field.key, []]));
}

/** Keeps what the form brought, all or none, and answers it as the app reads its files. */
export async function keepPageFiles(db: Database, env: Env, giver: PageFileGiver, fields: readonly PageFileDeclaration[], given: PageForm["given"]): Promise<Record<string, PluginFile[]>> {
  const person: PageFilePerson = { customerId: giver.customerId, orderId: giver.orderId };
  const kept = await storePageUploads(db, env.BUCKET, {
    appId: giver.appId,
    route: giver.route,
    person,
    uploaderKey: await pageUploadPersonKey(env, giver.appId, person),
    fields: fields.map((field) => pageFileField(field)),
    given,
  });
  return Object.fromEntries(Object.entries(kept).map(([key, files]) => [key, files.map((file): PluginFile => ({
    id: file.id,
    name: file.filename,
    mediaType: file.mediaType as PluginFileType,
    sizeBytes: file.sizeBytes,
    route: giver.route,
    givenBy: person,
    createdAt: new Date(file.createdAt * 1000).toISOString(),
    expiresAt: new Date(file.expiresAt * 1000).toISOString(),
  }))]));
}

/** Deletes what a form brought once the app refused the form: nothing of it is left to count or to find. Files the database would not let go now end by themselves. */
export async function dropPageFiles(db: Database, env: Env, files: Readonly<Record<string, readonly PluginFile[]>>): Promise<void> {
  await dropPageUploads(db, env.BUCKET, Object.values(files).flat().map((file) => file.id)).catch((error: unknown) => {
    console.error("[page-files] files of a refused form not deleted:", error instanceof Error ? error.name : "unknown error");
  });
}

/** A refusal of the store's own (`AppError`), as its status, code and message; null for anything else. */
export function pageFileRefusal(error: unknown): { status: number; code: string; message: string } | null {
  return error instanceof AppError ? { status: error.status, code: error.code, message: error.message } : null;
}


// The context every plugin handler receives (packages/plugin-sdk/docs/apps.md). It is
// the whole surface a plugin can reach: each call crosses the host bridge,
// which checks the plugin's granted manifest before doing anything. The same
// context is built for a sandboxed plugin (Dynamic Worker, live installs) and a
// bundled one (in-process, on every host). Part of the versioned plugin API.

import type { EventFacts, EventTopic, EventsApiVersion } from "@scalius/shared/events";
import type { PluginSettingValue } from "@scalius/shared/plugins";
import type { PluginCustomerRole, PluginCustomerRoleGrant } from "@scalius/shared/plugins/customer-roles";
import type { PluginJob } from "@scalius/shared/plugins/jobs";
import type { Buyer, Person, PluginMessageHtml, PluginMessageResult } from "@scalius/shared/plugins/messaging";
import type { AppText } from "@scalius/shared/plugins/reader-text";
import type { MessagingChannel } from "@scalius/shared/plugins/providers/channels";
import type { PluginFile, PluginFileSlice, PluginFileType } from "@scalius/shared/plugins/uploads";
import type { PluginRouteTextType } from "@scalius/shared/plugins/app-files";
import type { StableOperations } from "./operations.gen";

export type { StableInputSchemas, StableOperations, StableSchemas } from "./operations.gen";
export type { PluginCustomerRole, PluginCustomerRoleGrant } from "@scalius/shared/plugins/customer-roles";
export type { PluginJob, PluginJobStatus, PluginJobStepInput, PluginJobStepResult } from "@scalius/shared/plugins/jobs";
export type { Buyer, Person, PluginMessageHtml, PluginMessageLater, PluginMessageRefusal, PluginMessageRefused, PluginMessageResult, PluginMessageSent } from "@scalius/shared/plugins/messaging";
export type { MessagingChannel } from "@scalius/shared/plugins/providers/channels";
export type { PluginFile, PluginFileSlice, PluginFileType } from "@scalius/shared/plugins/uploads";
export type { PluginRouteTextType } from "@scalius/shared/plugins/app-files";

/** Store facts every handler may read. */
export interface PluginStoreInfo {
  name: string;
  /** Absolute storefront origin, or null until the merchant sets it. */
  url: string | null;
  currency: string;
  decimalPlaces: number;
  timezone: string;
  locale: string;
}

/** One `/api/v1` operation call: the same validation, RBAC and audit as the dashboard. */
export interface PluginApiCallInput {
  path?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  /**
   * The Idempotency-Key header (8 to 200 printable characters): every stable
   * mutation takes it, and a repeat within 24 hours returns the first result.
   * Required only where the operation's `idempotency` is `required` (stock moves).
   */
  idempotencyKey?: string;
}

export interface PluginApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  /**
   * A refusal: `code` is one of `APP_ERROR_CODES`. `details` is present only
   * for a code that declares it (`APP_ERROR_CODES[code].details`, such as
   * `details.orderId` of `admin_order_create_request_mismatch`), with exactly
   * the declared fields.
   */
  error: { code: string; message: string; details?: Record<string, unknown> } | null;
}

/** A stable operation's app name (`orders.get`). */
export type StableOperationName = keyof StableOperations;
/** What a stable operation takes: its path, query, body and `idempotencyKey`. */
export type OperationInput<Name extends StableOperationName> = StableOperations[Name]["input"];
/** What a stable operation answers in `data`. */
export type OperationData<Name extends StableOperationName> = StableOperations[Name]["data"];

export interface PluginApi {
  /**
   * Calls a stable app-API operation by its app name, the resource and the
   * verb (`orders.get`, `products.create`; `stableContract.operations` in
   * `@scalius/plugin-sdk/testing` lists them). A dashboard operation id
   * (`dashboard.resources.orders.get`) is unknown here. Any other
   * operation refuses with `api_operation_not_stable`, and one the approved
   * scopes do not cover with `api_operation_forbidden`. Buyer contact
   * fields (`x-scalius-protected` in the contract) read null unless the app
   * holds the matching `read_customer_*` scope.
   *
   * A stable operation named literally is typed from the contract: its input
   * is checked and `data` is what it answers (`OperationData<"orders.get">`).
   * A list of values it answers is open, so handle one you do not know. Name
   * the shape yourself (`call<Mine>(…)`) only for an operation chosen at run
   * time.
   */
  call<T = unknown, Name extends string = string>(operation: Name extends StableOperationName ? never : Name, input?: PluginApiCallInput): Promise<PluginApiResult<T>>;
  call<Name extends StableOperationName>(
    operation: Name,
    ...input: Record<string, never> extends OperationInput<Name> ? [input?: OperationInput<Name>] : [input: OperationInput<Name>]
  ): Promise<PluginApiResult<OperationData<Name>>>;
}

/**
 * Money in an object field or custom field, as every app boundary carries it
 * (the API, webhooks, functions, ports): integer minor units of `currency`,
 * the store currency (`ctx.store.currency`). `{ amountMinor: 125000, currency:
 * "BDT" }` is 1,250 taka. Writes take exactly this shape; a list field holds
 * an array of them.
 */
export interface PluginMoney {
  amountMinor: number;
  currency: string;
}

/** A value an indexed field holds; a money field matches a `PluginMoney` (or its `amountMinor`). */
export type PluginIndexValue = string | number | boolean | null | PluginMoney;

/**
 * Everything between two values of one field, or from one on: `{ gte: "2026-12-01", lt: "2027-01-01" }`
 * is December. It never matches a record that has no value there. Each bound is read as a value of
 * the field: `lte: "2026-02-30"` is refused, so write the end as `lt` the next month.
 */
export interface PluginRange {
  gte?: string | number | PluginMoney;
  gt?: string | number | PluginMoney;
  lte?: string | number | PluginMoney;
  lt?: string | number | PluginMoney;
}

export interface PluginObjectQuery {
  /** Values of an index's leading fields, then at most one range, on its next field: the page is then in that field's order. */
  where?: Record<string, PluginIndexValue | PluginRange>;
  orderBy?: { field: string; direction?: "asc" | "desc" };
  limit?: number;
  cursor?: string | null;
}

/** Which part of a total to read. */
export interface PluginTotalsQuery {
  /** Values of the total's leading `by` fields, then at most one range, on the next, as in a query. */
  where?: PluginObjectQuery["where"];
  /** One row for each combination of these `by` fields. Left out: one row for everything. */
  groupBy?: string[];
}

/** What a group of records adds up to. */
export interface PluginTotalsRow {
  /** The group's value of each `groupBy` field. */
  key: Record<string, PluginIndexValue>;
  /** How many records. */
  count: number;
  /** Each `sum` field added up: money as `PluginMoney`, an integer as a number. */
  sums: Record<string, number | PluginMoney>;
}

/** A record with the revision its last write gave it. */
export interface PluginRecordVersion<T extends Record<string, unknown> = Record<string, unknown>> {
  data: T;
  revision: number;
  handle: string | null;
  status: "active" | "draft" | "published";
}

/**
 * The revision a write requires: the one you read (the record is unchanged
 * since), or null (the record must not exist). A write that finds anything
 * else changes nothing and fails with `object_conflict`.
 */
export interface PluginWriteCondition {
  expectedRevision?: number | null;
}

/**
 * One app object. Every write advances the record's revision; pass the
 * revision you read to write only if nobody wrote since (compare-and-set).
 */
export interface PluginObjectCollection<T extends Record<string, unknown> = Record<string, unknown>, Totals = Record<string, PluginTotalsRow>> {
  get(id: string): Promise<T | null>;
  getByHandle(handle: string): Promise<(PluginRecordVersion<T> & { id: string }) | null>;
  /** The record and its revision, for a conditional write. */
  getVersion(id: string): Promise<PluginRecordVersion<T> | null>;
  put(id: string, record: T, options?: PluginWriteCondition & { handle?: string | null; status?: "active" | "draft" | "published" }): Promise<{ revision: number }>;
  /**
   * Merges top-level fields into an existing record (`object_not_found`
   * otherwise). Without `expectedRevision` a concurrent write is re-read and
   * merged again, so no update is lost.
   */
  update(id: string, patch: Partial<T>, options?: { expectedRevision?: number }): Promise<PluginRecordVersion<T>>;
  /**
   * Adds `delta` to a whole-number field (absent: 0; a missing record is
   * created), atomically. A money field is not a whole number: `update` it
   * with the new `PluginMoney`. A result outside `min`/`max` changes nothing and
   * fails with `object_out_of_range`: a balance never goes below its floor,
   * however many debits race.
   */
  increment(id: string, field: string, delta: number, options?: { min?: number; max?: number }): Promise<{ value: number; revision: number }>;
  delete(id: string, options?: PluginWriteCondition): Promise<boolean>;
  query(query?: PluginObjectQuery): Promise<{ records: Array<PluginRecordVersion<T> & { id: string }>; nextCursor: string | null }>;
  count(where?: PluginObjectQuery["where"]): Promise<number>;
  /**
   * Reads a total the type declares (`objects.<type>.totals`), which the
   * store keeps with every write: a month's sums cost the same however many
   * records there are. Without `groupBy` there is always one row, of zeros
   * when nothing matches; with it, a row for each group that has records, in
   * the order of its key. A total an update just added is built over the
   * records there were first (`object_index_building`: try again later).
   */
  totals<Name extends keyof Totals & string>(name: Name, query?: PluginTotalsQuery): Promise<{ rows: Array<Totals[Name]> }>;
}

/** One write of an atomic `ctx.objects.batch`; `check` writes nothing and only adds its condition. */
export type PluginObjectOperation =
  | { op: "put"; object: string; id: string; record: Record<string, unknown>; expectedRevision?: number | null; handle?: string | null; status?: "active" | "draft" | "published" }
  | { op: "delete"; object: string; id: string; expectedRevision?: number | null }
  | { op: "check"; object: string; id: string; expectedRevision: number | null };

/**
 * The app's declared objects by name (`ctx.objects.points`), and
 * `batch`: up to 25 puts, deletes and checks across objects, written
 * all-or-nothing in one database batch. Any failed condition aborts it with
 * `object_conflict` (`error.details.index` is not exposed; re-read and retry).
 */
export type PluginObjects = Record<string, PluginObjectCollection> & {
  batch(operations: PluginObjectOperation[]): Promise<{ revisions: Array<number | null> }>;
};

export interface PluginKv {
  get<T = unknown>(key: string): Promise<T | null>;
  /** The live entry and its revision, for `compareAndSet`. */
  getVersion<T = unknown>(key: string): Promise<{ value: T; revision: number } | null>;
  /** `secret: true` encrypts the value at rest, for a credential a service gives your app; reads answer it opened. */
  set(key: string, value: unknown, options?: { ttlSeconds?: number; secret?: boolean }): Promise<{ revision: number }>;
  /**
   * Sets the entry only while it is still at `expectedRevision` (null: no
   * live entry); otherwise nothing changes and it fails with `kv_conflict`.
   */
  compareAndSet(key: string, expectedRevision: number | null, value: unknown, options?: { ttlSeconds?: number; secret?: boolean }): Promise<{ revision: number }>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

export interface PluginHttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface PluginHttp {
  /** https only, to the manifest's `allowedHosts`; redirects are followed only to allowed hosts. */
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }): Promise<PluginHttpResponse>;
}

/**
 * The app's own custom fields (its namespace, declared in `customFields`).
 * The merchant's fields (`custom` namespace) are `ctx.api.call`
 * operations (`custom_fields.get_<owner>_values`, `set_<owner>_values`),
 * which never show an app another app's fields.
 */
export interface PluginCustomFields {
  /** Values of this plugin's own fields on one resource, typed per field (money as `PluginMoney`). */
  get(ownerType: string, ownerId: string): Promise<Record<string, unknown>>;
  set(ownerType: string, ownerId: string, values: Record<string, unknown>): Promise<void>;
}

export interface PluginMessaging {
  /**
   * Sends through the store's configured providers, from the store's sender. `to` names one person;
   * the platform finds the address and never returns it:
   * - `{ customer: id }` (needs `read_customers`): their own address, once they placed an order, have an
   *   account or were added by staff (`no_contact` before that);
   * - `{ order: id }` (needs `read_orders` too): the contact of that placed order, a guest's
   *   included (a checkout never paid answers `no_contact`);
   * - `{ address }`: a staff member's email, or an address held in a `messaging.recipients` field of
   *   your own records, exactly as the record holds it; any other address needs the sensitive
   *   `send_messages_any` scope (`messaging_recipient_not_allowed` otherwise).
   * `marketing: true` goes to a customer, or the customer of an order, only while they are subscribed on
   * that channel (`refused` otherwise), at the address they subscribed; e-mail then carries the store's
   * unsubscribe footer and RFC 8058 List-Unsubscribe headers. Transactional mail leaves it unset.
   * Marketing also keeps the store's quiet hours on the customer's own clock and its weekly
   * limit per customer, over every app: the answer is then `status: "later"` with the time to
   * call again. It needs an `idempotencyKey`, under which it goes at most once: a send that may
   * have gone is `unconfirmed`, never repeated.
   * Write each text as `{ en: "…", bn: "…" }`: the reader's own goes out, else English. It is the
   * language of the order, for a customer that of their latest order, for an address the store's.
   * Limits: `PLUGIN_MESSAGE_LIMITS` per message, `messagesPerMinute` of the store.
   */
  email(input: {
    to: Person;
    subject: AppText;
    html: PluginMessageHtml;
    text?: AppText;
    marketing?: boolean;
    /**
     * An order of the reader's: the store writes its private pay link where `html` (and `text`) say
     * `{payLink}`, while the message leaves. You never get the link: not in the answer, a log or the
     * thread. `refused` with `nothing_to_pay`, `not_payable`, `links_off` or `not_their_order` when
     * there is none to send. Needs `read_orders`; the same on `sms` and `chat`.
     */
    payLink?: string;
    /**
     * Sends at most once per key (8 to 200 printable characters) within 24
     * hours: a repeat, e.g. a redelivered event's handler, answers
     * `duplicate: true` and sends nothing. A failed send releases the key.
     * Derive it from what the message is about (`seller-notice-${splitId}`).
     */
    idempotencyKey?: string;
  }): Promise<PluginMessageResult>;
  /**
   * A text message, by the same recipient rules as `email`.
   * `idempotencyKey` (8-200 printable characters) sends it at most once in 24
   * hours: a repeat answers `duplicate: true` and sends nothing, and the
   * store's SMS gateway gets a key of its own for it. A failed send releases
   * the key. Derive it from what the message is about (`pickup-ready-${orderId}`).
   */
  sms(input: { to: Person; text: AppText; marketing?: boolean; payLink?: string; idempotencyKey?: string }): Promise<PluginMessageResult>;
  /**
   * A message in a chat (WhatsApp, Messenger, Instagram) through the store's own sender for that
   * channel. What it sends is filed in the buyer's thread, so staff read it.
   *
   * The channels take free words (`text`) only for 24 hours after the buyer last wrote there. After
   * that, or when they never wrote, WhatsApp takes a `template` the merchant had approved in their own
   * account, and the others take nothing. Give both and the store sends the one that may go; give
   * `text` alone and a closed window is `refused` with `window_closed`. `channel` left out is the one
   * the buyer last wrote on, else WhatsApp at their phone. `marketing: true` goes to people subscribed
   * on WhatsApp, with the store's quiet hours and weekly limit, as for `sms`; on the other channels it
   * is always `no_consent`. In a template `{payLink}` stands in one of the `parameters`.
   */
  chat(input: {
    to: Buyer;
    text?: AppText;
    /** Its name and language as the merchant's WhatsApp account lists them, and its values in order. */
    template?: { name: string; language: string; parameters?: string[] };
    channel?: MessagingChannel;
    marketing?: boolean;
    payLink?: string;
    idempotencyKey?: string;
  }): Promise<PluginMessageResult>;
  /** A dashboard notification for staff. */
  notifyStaff(input: { title: string; body?: string; url?: string }): Promise<void>;
  /**
   * A browser notification to a customer, or to the signed-in buyer of an order (rights as above):
   * Web Push to the browsers they subscribed on their account page, or the store's app push
   * provider. `url` is a store path (`/account/orders`). `delivered: false` when there is no
   * subscribed browser; a guest has none.
   */
  push(input: { to: Buyer; title: AppText; body?: AppText; url?: string; tag?: string }): Promise<{ delivered: boolean }>;
}

/**
 * Typed lines on order timelines (needs `write_orders`; each kind declared in
 * `manifest.admin.timeline`): the one way an app writes on a timeline. Staff
 * notes (`orders.comment_add`) are the dashboard's, not the app API's.
 */
export interface PluginTimeline {
  /**
   * Adds a line staff see on the order (and agents read): your app's name,
   * the kind's title and `message` (plain text, 500 characters), with up to
   * 10 small typed `fields`. Never put buyer contact data in it. The same
   * `idempotencyKey` (an event id) adds the line once. It changes nothing on
   * the order and emits no event.
   */
  add(input: {
    orderId: string;
    kind: string;
    message: string;
    fields?: Record<string, string | number | boolean>;
    idempotencyKey?: string;
  }): Promise<{ id: string }>;
}

/**
 * Actions on a placed order, for event handlers (a reaction after commit,
 * never a checkout decision): an `order.created` handler that finds the
 * order risky holds it for review, and the app releases that hold when its
 * own approval comes through. `hold`, `release` and `assessRisk` need the
 * write_orders scope, `riskHistory` read_orders. Each is idempotent per
 * order and app, so a redelivered event changes nothing.
 */
export interface PluginOrders {
  /**
   * Puts the order on hold for staff review: it is not shipped, handed over
   * or moved on until staff release it (cancelling stays possible). One hold
   * per order and app; a hold staff released is not placed again. Nothing is
   * ever cancelled automatically. `reason` (plain text, 500 characters) is
   * shown to staff: never put buyer contact data in it. Gift cards and
   * downloads of an order paid at checkout wait for the `order.created`
   * delivery of every app granted `write_orders` (at most 10 minutes after
   * the order was placed), so hold from that handler.
   */
  hold(input: { orderId: string; reason: string }): Promise<void>;
  /**
   * Releases the hold this app placed with `hold` (a company approver said
   * yes in the app's portal); needs write_orders. Never another app's hold,
   * the platform's review of a payment the app recorded, or a staff hold:
   * those stay with staff. `expectedRevision` is the order `revision` the
   * approval was based on; a change since is refused (`orders_conflict`)
   * and the hold stays. The release advances the revision (the new one is
   * returned). Releasing a released hold (by the app or staff) changes
   * nothing (`replayed`); no hold of this app on the order is
   * `orders_hold_not_found`. The same release as the stable operation
   * `orders.release_hold`.
   */
  release(input: { orderId: string; expectedRevision: number }): Promise<{ revision: number; replayed: boolean }>;
  /**
   * Advice staff see on the order's customer card: a level and up to five
   * reasons (200 characters each). One per order and app: the first stands.
   */
  assessRisk(input: { orderId: string; level: "low" | "medium" | "high"; reasons: string[] }): Promise<void>;
  /**
   * The buyer's other orders (the same customer record or account), counts
   * only, from their newest 100; this order, unpaid online checkouts and
   * deleted orders are left out. `delivered`: delivered or completed now
   * (kept in part counts, sent back whole or fully refunded does not).
   * `returnedToSender`: unpaid cash parcels that came back whole, never a
   * return after delivery. `open`: not finished yet.
   */
  riskHistory(orderId: string): Promise<{ orders: number; delivered: number; cancelled: number; returnedToSender: number; open: number }>;
}

/**
 * Roles the app gives customers (needs `read_customers`): a name the app
 * chooses (`seller`, `wholesale`: a lower-case letter, then up to 31
 * lower-case letters, digits, `_` or `-`) and an optional `ref`, the app's
 * own record id (`seller_42`). Each app reads and writes only its own roles,
 * at most 10 per customer. The app's proxied pages see them as
 * `request.customer.roles` and its checkout functions as
 * `cart.customer.roles`, so a page or price rule gates on a role without a
 * read of its own. Never put buyer contact data in a role or ref.
 */
export interface PluginCustomerRoles {
  /**
   * Gives the customer the role; granting it again only updates `ref`.
   * Refuses a missing or deleted customer (`customers_not_found`) and an
   * 11th role (`customer_roles_limit`).
   */
  grant(customerId: string, role: string, options?: { ref?: string | null }): Promise<void>;
  /** Takes the role away; a role the customer does not hold is not an error. */
  revoke(customerId: string, role: string): Promise<void>;
  /** The app's roles on the customer, by role (`grantedAt` ISO 8601). */
  list(customerId: string): Promise<PluginCustomerRoleGrant[]>;
}

export interface PluginCustomers {
  roles: PluginCustomerRoles;
}

/**
 * Background jobs (manifest `jobs`): a long admin action, such as an import
 * of hundreds of products, that one run cannot finish within its platform
 * calls and wall time. `start` keeps the job and returns at once; the
 * platform then runs the job's handler (`jobs[name]`) one step at a time,
 * right after the request and every minute after, each step a run of its
 * own with its own limits. A step gets `{ id, name, input, state, step, dueAt }`
 * and answers `{ state?, progress?, message?, done?, at? }`: `state` (64 KiB of
 * JSON) goes to the next step, `done: true` finishes. A step that throws, times
 * out or answers something invalid is tried again a minute later, three
 * times in all, then the job fails (`job_step_failed`, `job_invalid_step`).
 * A step may repeat after a crash (never more than that step), so make each
 * one safe to run again: pass an idempotency key derived from the job id and
 * step to writes. Show progress with `ui.progress(..., { live: true })`.
 *
 * Timed work is the same job with a time: `start(name, { at })`, or a step
 * that answers `{ at }` for the next one. It never runs before `at`, normally
 * runs within a minute or two of it, and runs late after an outage, behind a
 * backlog, or once an app that was off is back: read the record again, and
 * compare `dueAt` with the clock, before you act.
 */
export interface PluginJobs {
  /**
   * Starts a declared job with `input` (16 KiB of JSON). With `key` (8 to
   * 200 printable characters) a second start under it answers the first
   * job instead of starting another, and its time stands. With `at` (an ISO
   * 8601 time with its offset, at most 60 days ahead) it waits until then; a
   * past time runs at once. An app may have so many jobs running and so many
   * waiting (docs/apps.md, Limits): one more is refused with `jobs_limit`.
   */
  start(name: string, options?: { input?: unknown; key?: string; at?: string }): Promise<{ id: string; status: PluginJob["status"] }>;
  /** One of the app's jobs, or null. */
  get(id: string): Promise<PluginJob | null>;
  /** The app's jobs (of one job with `name`), newest first, at most 20. */
  list(options?: { name?: string; limit?: number }): Promise<PluginJob[]>;
  /** Stops a waiting or running job: it fails with `cancelled` (a step in flight does not commit). */
  cancel(id: string): Promise<PluginJob>;
  /** The same by the name and `key` it was started under; null when no job was. */
  cancel(job: { name: string; key: string }): Promise<PluginJob | null>;
}

/** Where the store fetches a file for the app: a request to one of the manifest's `allowedHosts`, as `ctx.http.fetch` makes it. */
export interface PluginFileSource {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

/**
 * The app's own files, private to it: those staff gave its admin forms (a
 * `ui.fileField`, whose value is the file's id), those people gave its pages
 * (`request.files`) and those it makes (a CSV for
 * the accountant, a payslip, a product feed). Hand an id to a job
 * (`ctx.jobs.start("import", { input: { fileId } })`), so its input stays
 * small. Another app's id, a deleted or expired one read as not found
 * (`files_not_found`).
 */
export interface PluginFiles {
  /**
   * Makes a file from `data` (text, or bytes), or from what one of your
   * `allowedHosts` answers (`from`): the store fetches it, bytes and all, so
   * a label or an invoice your service serves as a PDF never passes through
   * your code. It is kept when the answer is a 2xx and starts as its
   * `mediaType` does. It lives `ttlSeconds` (left out: 72 hours; at most a
   * year). `data` is at most 1 MiB; the store's size for one file bounds what
   * is fetched and appended.
   */
  create(file: { name: string; mediaType: PluginFileType; ttlSeconds?: number } & ({ data: string | Uint8Array; from?: undefined } | { from: PluginFileSource; data?: undefined })): Promise<PluginFile>;
  /**
   * Adds to the end of a file the app made, at most 1 MiB a call: a long
   * export is written by a job, a piece each step (at most 500). A step that
   * runs again after a crash replaces the pieces it wrote before, so write a
   * file from one job.
   */
  append(id: string, data: string | Uint8Array): Promise<PluginFile>;
  /** One of the app's files (its name, type and size), or null. */
  get(id: string): Promise<PluginFile | null>;
  /**
   * One slice of a file of text: at most `length` bytes (default and
   * most 256 KiB, least 4) from `offset` (default 0), ending after its last
   * line break unless it reaches the end of the file, so each slice holds
   * whole lines (a quoted CSV field spanning lines is yours to carry over).
   * Pass `nextOffset` as the next read's `offset` until `done`. One platform
   * call; keep `nextOffset` in the job's state.
   */
  read(id: string, options?: { offset?: number; length?: number }): Promise<PluginFileSlice>;
  /** Deletes the file once the app is done with it (true when there was one): nobody can open it from now on, and who is reading it already reads to its end. A file somebody gave goes by itself: staff's after 72 hours, a page's after its field's `ttlSeconds`. */
  delete(id: string): Promise<boolean>;
}

export interface PluginLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface PluginContext {
  plugin: { id: string; version: string };
  store: PluginStoreInfo;
  /** The installation's settings; secrets are present only here, decrypted. A feature's settings are present only while it is on. */
  settings: Readonly<Record<string, PluginSettingValue>>;
  /**
   * The app's features that are on (`manifest.features`). An off feature's
   * providers, routes, jobs and settings do not exist; use this to leave its
   * parts out of shared screens (`ctx.features.includes("pathao")`).
   */
  features: readonly string[];
  api: PluginApi;
  objects: PluginObjects;
  kv: PluginKv;
  http: PluginHttp;
  customFields: PluginCustomFields;
  messaging: PluginMessaging;
  timeline: PluginTimeline;
  orders: PluginOrders;
  customers: PluginCustomers;
  jobs: PluginJobs;
  files: PluginFiles;
  log: PluginLogger;
}

/**
 * What an event handler receives (the webhook delivery body, minus `data`:
 * read the resource's current state with `ctx.api`).
 *
 * Delivery is at least once. The same event can arrive again (a retry after
 * your handler threw or timed out, a lost acknowledgement), so make handlers
 * idempotent: `id` is stable across every attempt, use it as your
 * idempotency key (store it, or pass it as `idempotencyKey` to
 * `ctx.api.call`). Events are not ordered across resources.
 *
 * Your plugin also receives events caused by its own writes (an
 * `order.updated` after it edits an order), as Shopify apps do. Write only
 * when something would change, so your handler converges instead of looping.
 * The platform bounds runaway loops with your `ctx.api` rate limit and a cap
 * on deliveries in flight, not by filtering your own events.
 *
 * A handler that throws or times out is retried with backoff (1 min, 5 min,
 * 30 min, 1 h, 3 h, 6 h, 12 h; 8 attempts), then the delivery is exhausted
 * and the merchant can retry it from the app's page.
 */
export interface PluginEvent<T extends EventTopic = EventTopic> {
  /** The event id: your idempotency key. */
  id: string;
  topic: T;
  apiVersion: EventsApiVersion;
  occurredAt: string;
  resource: { type: string; id: string };
  /**
   * The topic's facts (`EVENT_FACT_SCHEMAS`): a status is one of its
   * resource's states, so a misspelt or retired one fails to compile. Later
   * facts may add keys.
   */
  facts: EventFacts<T> & Record<string, unknown>;
}

/**
 * A route request as the plugin sees it: headers are filtered, cookies and
 * auth never pass. Admin and public routes see only `accept`,
 * `accept-language`, `content-type`, `idempotency-key`, `if-none-match`,
 * `user-agent` and `x-requested-with`; webhook routes see every header except credentials and
 * network headers (so provider signature headers arrive). Bodies are capped:
 * 1 MiB admin and webhooks, 256 KiB public (a form with files: what one upload
 * may be on this store, 5 or 20 MiB, all its files together).
 */
export interface PluginRouteRequest {
  method: string;
  /** The path after the route name. */
  subpath: string;
  query: Record<string, string>;
  /**
   * Lowercase names. `idempotency-key` is the caller's own id for the work,
   * the same on every try: a full screen's queued call always sends one.
   */
  headers: Record<string, string>;
  /**
   * Parsed JSON when the body is JSON, an object of fields when it is a form
   * (`application/x-www-form-urlencoded`, or `multipart/form-data` on a
   * route with `files`), else null. Files are never in it: see `files`.
   */
  body: unknown;
  /** Webhook routes: the exact body text, for signature checks. Null elsewhere. */
  rawBody: string | null;
  /** Admin routes: the staff member's id. */
  staffId: string | null;
  /**
   * Admin routes: the app's own rights this person has (`rights` in the
   * manifest), by id: `request.rights.includes("discount")`. Empty wherever
   * no staff member asks.
   */
  rights: readonly string[];
  /**
   * Public routes reached through the storefront proxy (`/apps/<id>/...`):
   * the signed-in customer's id, resolved by the platform from the store's
   * own session (the app never sees a cookie or token). Null for guests, on
   * direct API requests and on every other surface. Use it to key the
   * buyer's own records; read more with `ctx.api` if the app has
   * `read_customers`.
   *
   * Forms: a signed-in buyer's form post (`POST`, `PUT`, `PATCH`, `DELETE`
   * as a form, multipart or text body) reaches the handler only with the
   * platform's form token verified. The storefront adds the token to every
   * `<form method="post">` on your proxy, so plain HTML forms work without
   * JavaScript and need nothing from you; the field is removed from `body`.
   * JSON requests need no token (a cross-site page cannot send them).
   *
   * `roles`: the roles this app gave the customer (`ctx.customers.roles`),
   * by role, read with the session. Gate a seller portal on
   * `request.customer?.roles.some((entry) => entry.role === "seller")`.
   */
  customer?: { id: string; roles: PluginCustomerRole[] } | null;
  /**
   * A public route with `needs: "order"`: the order this buyer proved, a
   * guest's too. Never null there; absent on every other route. Work with this
   * id, not with one the page or the form sent, and read the rest with
   * `ctx.api.call("orders.get", { path: { id: request.order.id } })` if the
   * app has `read_orders`.
   */
  order?: { id: string } | null;
  /**
   * A public route that declares `files`: what the form brought, by field, in
   * the order chosen; a field left empty is `[]`. Absent on every other route.
   * The store typed them by their bytes, held them to the field's limits and
   * keeps them, private, as this person's: work with these ids, not with one a
   * form sent as text. Answer with a status of 400 or more, or throw, and they
   * are deleted again.
   */
  files?: Readonly<Record<string, readonly PluginFile[]>>;
  /**
   * Public routes: the store's own pages to link and redirect to (never
   * hard-code `/account`). Root paths: on a market presence page the
   * platform keeps every link, form action and redirect inside the presence.
   * Null on admin and webhook routes.
   */
  routes?: PluginStorefrontRoutes | null;
}

/** The store's core pages (`request.routes`). */
export interface PluginStorefrontRoutes {
  readonly home: string;
  readonly search: string;
  readonly cart: string;
  /** The buyer's account. */
  readonly account: string;
  /** Where a guest signs in. */
  readonly signIn: string;
  /** The buyer's order history. */
  readonly orders: string;
  /** Guest order lookup. */
  readonly trackOrder: string;
}

/**
 * A route answers one of: JSON (`body`, or nothing for 204), one of the app's
 * files (`file`), or text of another type (`text`), the last two on public and
 * webhook routes. A file and text are saved by a browser, never shown as a
 * page, and a file answers `If-None-Match`. A plugin may not
 * set cookies, CSP, CORS, `content-type` or redirect `location` headers.
 * Admin responses are never cached. A public or webhook response is
 * `no-store` unless it sets exactly `cache-control: public, max-age=N` with
 * N ≤ 300.
 */
export interface PluginRouteResponse {
  status?: number;
  headers?: Record<string, string>;
  /**
   * JSON for API routes; a UI document (`ui.page(...)`) for admin pages,
   * cards and widgets; an action result (`ui.result(...)`) for buttons and
   * forms; `{ html, head? }` for sections and product-slot components; `{ page }` or
   * `{ redirect }` for a proxied page navigation.
   */
  body?: unknown;
  /** The id of one of the app's files (`ctx.files`), streamed: a feed keeps this route's address and the app swaps the id. */
  file?: string;
  /** At most 1 MiB of text that is not JSON: a feed of one page, an answer to a service that reads XML. */
  text?: { mediaType: PluginRouteTextType; content: string };
}

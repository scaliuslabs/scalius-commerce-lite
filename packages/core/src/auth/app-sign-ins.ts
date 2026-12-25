// A device outside the dashboard signed in to one app: the app's phone app, a
// card reader (packages/plugin-sdk/docs/apps.md, "Devices outside the
// dashboard"). It shows a code; a staff member types that code in the
// dashboard and allows it; the device then acts as that person on the app's
// `external` admin routes, and on nothing else: its token is a kind only
// those routes read.
//
// The device keeps two secrets in turn. Its device code collects the token
// while the code lives; the token is made from that code and a key of this
// deployment, so an answer lost on the way is simply asked again and only
// hashes are ever stored. A sign-in ends after 90 days without use, after a
// year in any case, and with the person's dashboard sessions
// (`endStaffSignIns`).

import { randomString } from "@scalius/shared/random";
import { hmacSha256Hex, sha256Hex } from "@scalius/shared/hash";
import { appSignIns, pluginInstallations, session, user } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { and, desc, eq, gt, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { sweepExpiredRows } from "../utils/sweep-expired-rows";
import { liveStaffSql } from "./rbac/helpers";

/** A code a device shows lives this long and is allowed once; the device then has as long to collect its token. */
export const APP_SIGN_IN_CODE_SECONDS = 10 * 60;
/** How often a waiting device asks whether it was allowed. */
export const APP_SIGN_IN_POLL_SECONDS = 5;
/** A sign-in unused for this long ends. */
export const APP_SIGN_IN_UNUSED_SECONDS = 90 * 24 * 60 * 60;
/** No sign-in outlives this, however often it is used. */
export const APP_SIGN_IN_MAX_SECONDS = 365 * 24 * 60 * 60;
/** A used sign-in is written at most once per this long. */
const RENEW_AFTER_SECONDS = 24 * 60 * 60;

const TOKEN_PREFIX = "scalius_app_";
const TOKEN_PATTERN = /^scalius_app_[0-9a-f]{64}$/;
/** No 0, 1, I or O: a person reads the code from a screen or a paper slip. */
const USER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const USER_CODE_LENGTH = 8;
const DEVICE_CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const DEVICE_CODE_LENGTH = 43;

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A bearer value that is a device's sign-in to an app; every other credential is not. */
export function isAppSignInToken(value: string | null | undefined): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/** The code as typed, with or without the dash, in either case. */
function plainUserCode(value: string): string {
  return value.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

const userCodeHash = (key: string, code: string) => hmacSha256Hex(key, `user-code\0${plainUserCode(code)}`);
const tokenOf = async (key: string, deviceCode: string) => `${TOKEN_PREFIX}${await hmacSha256Hex(key, `token\0${deviceCode}`)}`;

/** The code a waiting device shows, still open to a person. */
const waiting = (codeHash: string, now: number) =>
  and(eq(appSignIns.userCodeHash, codeHash), isNull(appSignIns.userId), gt(appSignIns.expiresAt, now));

/** Opens a sign-in for a device: the code it shows, and the one it keeps to itself. */
export async function startAppSignIn(
  db: Database,
  key: string,
  input: { pluginId: string; deviceName: string },
  now = nowSeconds(),
): Promise<{ deviceCode: string; userCode: string }> {
  const deviceCode = randomString(DEVICE_CODE_ALPHABET, DEVICE_CODE_LENGTH);
  const code = randomString(USER_CODE_ALPHABET, USER_CODE_LENGTH);
  await db.insert(appSignIns).values({
    id: `asi_${nanoid(20)}`,
    pluginId: input.pluginId,
    deviceName: input.deviceName,
    deviceCodeHash: await sha256Hex(deviceCode),
    userCodeHash: await userCodeHash(key, code),
    expiresAt: now + APP_SIGN_IN_CODE_SECONDS,
    createdAt: now,
  });
  return { deviceCode, userCode: `${code.slice(0, 4)}-${code.slice(4)}` };
}

/** What a person reads before they allow a device; null for a code that is wrong, used or over. */
export async function readWaitingAppSignIn(
  db: Database,
  key: string,
  userCode: string,
  now = nowSeconds(),
): Promise<{ pluginId: string; deviceName: string } | null> {
  const row = await db.select({ pluginId: appSignIns.pluginId, deviceName: appSignIns.deviceName })
    .from(appSignIns).where(waiting(await userCodeHash(key, userCode), now)).get();
  return row ?? null;
}

/** The person allows the device to act as them in its app: once, whoever else has the code. */
export async function allowAppSignIn(
  db: Database,
  key: string,
  input: { userCode: string; userId: string },
  now = nowSeconds(),
): Promise<{ pluginId: string; deviceName: string } | null> {
  const [row] = await db.update(appSignIns).set({ userId: input.userId, allowedAt: now, userCodeHash: null, expiresAt: now + APP_SIGN_IN_CODE_SECONDS })
    .where(waiting(await userCodeHash(key, input.userCode), now))
    .returning({ pluginId: appSignIns.pluginId, deviceName: appSignIns.deviceName });
  return row ?? null;
}

/** The person refuses the device: its next question answers that the code is over. */
export async function refuseAppSignIn(db: Database, key: string, userCode: string, now = nowSeconds()): Promise<boolean> {
  const rows = await db.delete(appSignIns).where(waiting(await userCodeHash(key, userCode), now)).returning({ id: appSignIns.id });
  return rows.length > 0;
}

export type AppSignInAnswer = { status: "waiting" } | { status: "allowed"; token: string } | { status: "over" };

/**
 * A waiting device asks. Once allowed it gets its token, and the same one
 * again for ten minutes after it was allowed; refused, expired and unknown
 * codes all read `over`.
 */
export async function collectAppSignIn(db: Database, key: string, deviceCode: string, now = nowSeconds()): Promise<AppSignInAnswer> {
  const row = await db.select({ id: appSignIns.id, userId: appSignIns.userId, tokenHash: appSignIns.tokenHash })
    .from(appSignIns)
    .where(and(
      eq(appSignIns.deviceCodeHash, await sha256Hex(deviceCode)),
      gt(sql`coalesce(${appSignIns.allowedAt}, ${appSignIns.createdAt})`, now - APP_SIGN_IN_CODE_SECONDS),
    ))
    .get();
  if (!row) return { status: "over" };
  if (!row.userId) return { status: "waiting" };
  const token = await tokenOf(key, deviceCode);
  if (row.tokenHash === null) {
    await db.update(appSignIns).set({ tokenHash: await sha256Hex(token), lastUsedAt: now, expiresAt: now + APP_SIGN_IN_UNUSED_SECONDS })
      .where(and(eq(appSignIns.id, row.id), isNull(appSignIns.tokenHash)));
  }
  return { status: "allowed", token };
}

export interface AppSignInPerson {
  id: string;
  name: string;
  email: string;
  isSuperAdmin: boolean;
  twoFactorEnabled: boolean;
  mustChangePassword: boolean;
  mustEnrollTwoFactor: boolean;
}

/**
 * Who a device's token acts as, and in which app: read on every call, so an
 * ended sign-in or a blocked person stops at once. Using it moves its end,
 * once a day at most, never past its year.
 */
export async function readAppSignIn(
  db: Database,
  token: string,
  now = nowSeconds(),
): Promise<{ id: string; pluginId: string; person: AppSignInPerson } | null> {
  const row = await db.select({
    id: appSignIns.id,
    pluginId: appSignIns.pluginId,
    expiresAt: appSignIns.expiresAt,
    allowedAt: appSignIns.allowedAt,
    lastUsedAt: appSignIns.lastUsedAt,
    person: {
      id: user.id,
      name: user.name,
      email: user.email,
      isSuperAdmin: user.isSuperAdmin,
      twoFactorEnabled: user.twoFactorEnabled,
      mustChangePassword: user.mustChangePassword,
      mustEnrollTwoFactor: user.mustEnrollTwoFactor,
    },
  }).from(appSignIns).innerJoin(user, eq(user.id, appSignIns.userId))
    .where(and(eq(appSignIns.tokenHash, await sha256Hex(token)), gt(appSignIns.expiresAt, now), liveStaffSql(appSignIns.userId)))
    .get();
  if (!row) return null;
  const end = Math.min(now + APP_SIGN_IN_UNUSED_SECONDS, (row.allowedAt ?? 0) + APP_SIGN_IN_MAX_SECONDS);
  if ((row.lastUsedAt ?? 0) + RENEW_AFTER_SECONDS <= now) {
    await db.update(appSignIns).set({ lastUsedAt: now, expiresAt: end })
      .where(and(eq(appSignIns.id, row.id), eq(appSignIns.expiresAt, row.expiresAt)));
  }
  const { person } = row;
  return {
    id: row.id,
    pluginId: row.pluginId,
    person: {
      ...person,
      isSuperAdmin: person.isSuperAdmin === true,
      twoFactorEnabled: person.twoFactorEnabled === true,
      mustChangePassword: person.mustChangePassword === true,
      mustEnrollTwoFactor: person.mustEnrollTwoFactor === true,
    },
  };
}

export interface AppSignInView {
  id: string;
  pluginId: string;
  appName: string;
  deviceName: string;
  personName: string;
  allowedAt: number;
  lastUsedAt: number | null;
  expiresAt: number;
}

/** The most sign-ins one list shows; the newest first. */
export const APP_SIGN_IN_LIST_MAX = 100;

/** The live sign-ins of one person, or of one app. */
export async function listAppSignIns(
  db: Database,
  of: { userId: string } | { pluginId: string },
  now = nowSeconds(),
): Promise<AppSignInView[]> {
  const rows = await db.select({
    id: appSignIns.id,
    pluginId: appSignIns.pluginId,
    appName: sql<string | null>`substr(json_extract(${pluginInstallations.manifestJson}, '$.name'), 1, 80)`,
    deviceName: appSignIns.deviceName,
    personName: user.name,
    allowedAt: appSignIns.allowedAt,
    lastUsedAt: appSignIns.lastUsedAt,
    expiresAt: appSignIns.expiresAt,
  }).from(appSignIns)
    .innerJoin(user, eq(user.id, appSignIns.userId))
    .innerJoin(pluginInstallations, eq(pluginInstallations.pluginId, appSignIns.pluginId))
    .where(and(
      "userId" in of ? eq(appSignIns.userId, of.userId) : eq(appSignIns.pluginId, of.pluginId),
      isNotNull(appSignIns.tokenHash),
      gt(appSignIns.expiresAt, now),
    ))
    .orderBy(desc(appSignIns.allowedAt), desc(appSignIns.id))
    .limit(APP_SIGN_IN_LIST_MAX)
    .all();
  return rows.map((row) => ({ ...row, appName: row.appName ?? row.pluginId, allowedAt: row.allowedAt ?? 0 }));
}

/** Ends one sign-in: by the person it acts as, by whoever manages its app, or by the device itself. */
export async function endAppSignIn(
  db: Database,
  which: { id: string; userId: string } | { id: string; pluginId: string } | { token: string },
): Promise<boolean> {
  const rows = await db.delete(appSignIns).where(
    "token" in which
      ? eq(appSignIns.tokenHash, await sha256Hex(which.token))
      : and(eq(appSignIns.id, which.id), "userId" in which ? eq(appSignIns.userId, which.userId) : eq(appSignIns.pluginId, which.pluginId)),
  ).returning({ id: appSignIns.id });
  return rows.length > 0;
}

/**
 * Signs a person out everywhere: their dashboard sessions, and with them the
 * devices they signed in to apps. Every place that ends a person's sessions
 * uses this one, so a device never outlives them. `keep` names the session
 * that stays (this browser's); `when` guards both, for a caller whose own
 * session must still be live.
 */
export function endStaffSignIns(db: Database, userId: string, options: { keep?: SQL; when?: SQL } = {}) {
  return [
    db.delete(session).where(and(eq(session.userId, userId), options.keep ? sql`NOT (${options.keep})` : undefined, options.when))
      .returning({ id: session.id }),
    endStaffAppSignIns(db, userId, options.when),
  ] as const;
}

/** The half of `endStaffSignIns` for a change whose dashboard sessions Better Auth ends itself. */
export function endStaffAppSignIns(db: Database, userId: string, when?: SQL) {
  return db.delete(appSignIns).where(and(eq(appSignIns.userId, userId), when)).returning({ id: appSignIns.id });
}

/** Codes nobody allowed and sign-ins past their end. */
export async function cleanupExpiredAppSignIns(db: Database, options: { nowSeconds?: number; limit?: number } = {}) {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
  return sweepExpiredRows(db, appSignIns, appSignIns.id, lte(appSignIns.expiresAt, options.nowSeconds ?? nowSeconds()), limit);
}

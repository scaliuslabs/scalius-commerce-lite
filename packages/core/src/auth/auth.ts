// src/lib/auth.ts
import { betterAuth } from "better-auth/minimal";
import { APIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { twoFactor, admin } from "better-auth/plugins";
import { and, eq, ne, sql } from "drizzle-orm";
import { getDb, safeBatch } from "@scalius/database/client";
import * as schema from "@scalius/database/schema";
import {
  EMPTY_IDENTITY_HANDOFF_CONFIG,
  dashboardBasePathFromUrl,
  joinPlatformUrl,
  type PlatformConfig,
} from "@scalius/shared/platform-config";
import { mayHaveGone, sendFailureOf, type AppProviders } from "../integrations/provider-port";
import { identityHandoff } from "./identity-handoff";
import { passwordIsAtSignInService } from "./own-password";
import { createTwoFactorRecoveryCodeStorage, generateRecoveryCodes } from "./two-factor-method-challenge";
import { onlyTheAuthenticatorInUse, twoStepCodePurpose } from "./authenticator-in-use";
import {
  PASSWORD_RESET_TTL_SECONDS,
  STAFF_INVITE_TTL_SECONDS,
  sendStaffPasswordChangedEmail,
  staffInviteEmail,
  staffPasswordResetEmail,
  staffSignInServiceEmail,
  staffTwoStepCodeEmail,
} from "./staff-emails";
import {
  AUTH_PASSWORD_MAX_LENGTH,
  AUTH_PASSWORD_MIN_LENGTH,
  upgradeStoredPasswordHash,
} from "./credential-account";
import { hashPassword, verifyPassword } from "./password-hash";
import { STAFF_SESSION_TTL_SECONDS } from "./staff-session";
import { BETTER_AUTH_RESET_PREFIX, RESET_LINK_PREFIX, liveResetIdentifier } from "./reset-token-markers";
import { retryTransientD1 } from "../utils/transient-d1";
import { readStoreName, sendCodeEmail, sendEmailUnderPause } from "../modules/notifications";
import { readStaffLanguage } from "../modules/settings";
import { startsWithText } from "../utils/text-match";
import { INVITATION_MACHINE, invitationCan } from "./invitation-state";
import { endStaffDevices } from "./app-sign-ins";

function getEmailRuntimeContext(env: Env, appProviders: AppProviders | undefined) {
  const source = env as Record<string, unknown>;
  return {
    env: source,
    encryptionKey: source.CREDENTIAL_ENCRYPTION_KEY as string | undefined,
    appProviders,
  };
}

export interface CreateAuthOptions {
  /** The request's app providers: staff email (sign-in codes, invites, resets) goes through an app sender the merchant chose. */
  appProviders?: AppProviders;
  /**
   * A two-step code reached no sender. Better Auth answers "sent" whatever
   * its sender does, so the caller must tell the person itself; it only asks
   * for a code after a right password or inside a session.
   */
  onStaffCodeNotSent?: () => void;
}

function readString(env: Env, key: string): string | undefined {
  const value = (env as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readPlatformConfig(env: Env): PlatformConfig | undefined {
  const value = (env as Record<string, unknown>).PLATFORM_CONFIG;
  return value && typeof value === "object" ? (value as PlatformConfig) : undefined;
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/**
 * Create Better Auth instance with the request's composed environment.
 *
 * `BETTER_AUTH_SECRET` is derived from `SCALIUS_SECRET` at Worker entry and
 * `BETTER_AUTH_URL` is the dashboard URL resolved from Platform settings. The
 * dashboard URL may carry a path prefix; Better Auth receives the bare origin
 * as `baseURL` and the prefix inside `basePath`, while every dashboard link is
 * joined onto the full URL so the prefix survives. Nothing is read from
 * `process.env`; the request `Env` is the only source.
 */
export function createAuth(env: Env, options: CreateAuthOptions = {}) {
  const db = getDb(env);

  const secret = readString(env, "BETTER_AUTH_SECRET");
  // The dashboard URL. Never the API origin: reset links open dashboard routes.
  const dashboardUrl = readString(env, "BETTER_AUTH_URL");
  const baseURL = originOf(dashboardUrl);
  const dashboardBasePath = dashboardBasePathFromUrl(dashboardUrl);
  const appName = "Scalius Commerce";
  const emailRuntimeContext = getEmailRuntimeContext(env, options.appProviders);
  const platform = readPlatformConfig(env);
  const handoffConfig = platform?.identityHandoff ?? EMPTY_IDENTITY_HANDOFF_CONFIG;

  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not set. It is derived from SCALIUS_SECRET at Worker entry.");
  }

  return betterAuth({
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        twoFactor: schema.twoFactor,
        rateLimit: schema.rateLimit,
      },
    }),
    secret,
    baseURL,
    // The API Worker serves these routes on the dashboard host, below its base path.
    basePath: `${dashboardBasePath}/api/auth`,
    appName,
    emailAndPassword: {
      // An operator-managed identity provider may switch password sign-in
      // off; the Platform settings only allow that while the handoff is on.
      enabled: !handoffConfig.localLoginDisabled,
      requireEmailVerification: false,
      minPasswordLength: AUTH_PASSWORD_MIN_LENGTH,
      maxPasswordLength: AUTH_PASSWORD_MAX_LENGTH,
      // Self-describing hashes sized to the host (auth/password-hash.ts): Small capacity
      // cannot spend Better Auth's ~80 ms of scrypt inside a 10 ms request. A
      // password that verifies against a hash this deployment would not write
      // now (another capacity's cost, Better Auth's own format) is rewritten.
      password: {
        hash: (password: string) => hashPassword(password, { pepperKey: emailRuntimeContext.encryptionKey }),
        verify: async ({ hash, password }: { hash: string; password: string }) => {
          const verdict = await verifyPassword(hash, password, { pepperKey: emailRuntimeContext.encryptionKey });
          if (verdict.needsRehash) {
            await upgradeStoredPasswordHash(db, hash, password, { pepperKey: emailRuntimeContext.encryptionKey });
          }
          return verdict.valid;
        },
      },
      // Staff invites reuse this token; sendResetPassword extends theirs to 7 days.
      resetPasswordTokenExpiresIn: PASSWORD_RESET_TTL_SECONDS,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token }: {
        user: { id: string; email: string; name: string };
        token: string;
      }) => {
        if (!dashboardUrl) {
          throw new Error("BETTER_AUTH_URL is required for password reset links");
        }
        // Their password is at the sign-in service: the mail says so, and the link Better Auth just made goes.
        if (await passwordIsAtSignInService(db, handoffConfig, user.id)) {
          await db.delete(schema.verification).where(and(
            startsWithText(schema.verification.identifier, RESET_LINK_PREFIX),
            eq(schema.verification.value, user.id),
          ));
          const [store, language] = await Promise.all([readStoreName(db), readStaffLanguage(db, user.id)]);
          const message = staffSignInServiceEmail({ store, name: user.name, service: handoffConfig, language });
          await sendCodeEmail(db, { startedBy: "visitor", to: user.email, ...message }, emailRuntimeContext, { askAlways: true });
          return;
        }
        const inviteState = await db
          .select({
            role: schema.user.role,
            mustChangePassword: schema.user.mustChangePassword,
            invitationId: schema.adminInvitations.id,
            invitationStatus: schema.adminInvitations.status,
            invitedByUserId: schema.adminInvitations.invitedByUserId,
          })
          .from(schema.user)
          .leftJoin(
            schema.adminInvitations,
            eq(schema.adminInvitations.userId, schema.user.id),
          )
          .where(eq(schema.user.id, user.id))
          .get();
        const invitationId = inviteState?.invitationId ?? null;
        const isAdminInviteSetup = inviteState?.role === "admin"
          && inviteState.mustChangePassword === true
          && inviteState.invitationStatus === "pending";
        const identifier = await liveResetIdentifier(token);
        const sentAt = new Date();
        const expiresAt = new Date(sentAt.getTime() + (isAdminInviteSetup ? STAFF_INVITE_TTL_SECONDS : PASSWORD_RESET_TTL_SECONDS) * 1000);
        // One live link per person: a new invite or reset link replaces the older ones.
        await safeBatch(db, [
          db.delete(schema.verification).where(and(
            startsWithText(schema.verification.identifier, RESET_LINK_PREFIX),
            eq(schema.verification.value, user.id),
            ne(schema.verification.identifier, identifier),
          )),
          db.update(schema.verification)
            .set({ expiresAt, updatedAt: sentAt })
            .where(eq(schema.verification.identifier, identifier)),
        ]);

        const link = new URL(joinPlatformUrl(dashboardUrl, "/auth/reset-password"));
        // Fragments are not sent to Cloudflare or included in Referer. The
        // dashboard exchanges and removes this one-time value immediately.
        link.hash = `${isAdminInviteSetup ? "invite" : "token"}=${encodeURIComponent(token)}`;
        const store = await readStoreName(db);
        const inviter = isAdminInviteSetup && inviteState?.invitedByUserId
          ? await db.select({ name: schema.user.name }).from(schema.user)
            .where(eq(schema.user.id, inviteState.invitedByUserId)).get()
          : undefined;
        const message = isAdminInviteSetup
          ? staffInviteEmail({ store, inviterName: inviter?.name.trim() || null, name: user.name, link: link.href })
          : staffPasswordResetEmail({ store, name: user.name, link: link.href });
        // An invite can be sent again by whoever asked for it; a forgotten password waits for nobody.
        const failure = await (isAdminInviteSetup
          ? sendEmailUnderPause(db, { purpose: "staff", startedBy: "staff", to: user.email, ...message }, emailRuntimeContext, { askAlways: true })
          : sendCodeEmail(db, { startedBy: "visitor", to: user.email, ...message }, emailRuntimeContext, { askAlways: true })).then(() => null, sendFailureOf);

        if (failure) {
          if (invitationId) {
            await db
              .update(schema.adminInvitations)
              .set({
                deliveryStatus: "failed",
                expiresAt: null,
                updatedAt: new Date(),
              })
              .where(eq(schema.adminInvitations.id, invitationId));
          }
          throw new Error("Password reset email delivery failed");
        }

        if (invitationId && isAdminInviteSetup) {
          await db
            .update(schema.adminInvitations)
            .set({
              deliveryStatus: "sent",
              lastSentAt: sentAt,
              expiresAt,
              updatedAt: sentAt,
            })
            .where(eq(schema.adminInvitations.id, invitationId));
        }
      },
      onPasswordReset: async ({ user }: { user: { id: string; name: string; email: string } }) => {
        const acceptedAt = new Date();
        let wasInvite = false;
        try {
          const before = await db
            .select({ mustChangePassword: schema.user.mustChangePassword })
            .from(schema.user)
            .where(eq(schema.user.id, user.id))
            .get();
          wasInvite = before?.mustChangePassword === true;
          await retryTransientD1(
            () => safeBatch(db, [
              db.update(schema.user)
                .set({ mustChangePassword: false, updatedAt: sql`unixepoch()` })
                .where(eq(schema.user.id, user.id)),
              // Only a pending invitation is accepted: a later reset keeps the first acceptance.
              db.update(schema.adminInvitations)
                .set({
                  status: INVITATION_MACHINE.moves.accept.to,
                  acceptedAt,
                  updatedAt: acceptedAt,
                })
                .where(and(eq(schema.adminInvitations.userId, user.id), invitationCan("accept"))),
            ]),
            { delaysMs: [100, 250] },
          );
        } catch {
          // Better Auth revokes existing sessions after this callback returns.
          // Never let ancillary invitation bookkeeping prevent that revocation.
          console.error("Password-reset onboarding reconciliation failed");
        }
        // Better Auth ends the dashboard sessions; the devices signed in to apps and the scanner phones end here.
        try {
          await retryTransientD1(() => db.batch(endStaffDevices(db, user.id)), { delaysMs: [100, 250] });
        } catch {
          console.error("A password reset could not end the person's devices");
        }
        // Accepting an invite sets a first password; only a real reset gets the notice.
        if (!wasInvite) {
          await sendStaffPasswordChangedEmail({ db, env: emailRuntimeContext.env, dashboardUrl, user, appProviders: options.appProviders });
        }
      },
    },
    // The one place a password comes into being through Better Auth, whichever
    // of its routes asks: none for somebody whose password is at the sign-in service.
    databaseHooks: {
      account: {
        create: {
          before: async (row: { providerId: string; userId: string }) => {
            if (row.providerId === "credential" && await passwordIsAtSignInService(db, handoffConfig, row.userId)) {
              throw new APIError("FORBIDDEN", { code: "PASSWORD_AT_SIGN_IN_SERVICE", message: "This person signs in with the store's sign-in service and has no password here." });
            }
          },
        },
      },
    },
    // A reset or invite token is a bearer secret mailed in a link: only its
    // hash is stored (reset-token-markers.ts). Other identifiers name rows
    // that a signed cookie or a session already guards.
    verification: {
      storeIdentifier: {
        default: "plain",
        overrides: {
          [BETTER_AUTH_RESET_PREFIX]: {
            hash: (identifier: string) => liveResetIdentifier(identifier.slice(BETTER_AUTH_RESET_PREFIX.length)),
          },
        },
      },
    },
    session: {
      expiresIn: STAFF_SESSION_TTL_SECONDS,
      // The API's session read slides sessions, capped at an absolute
      // lifetime (staff-session.ts); Better Auth's own refresh has no cap.
      disableSessionRefresh: true,
      additionalFields: {
        twoFactorVerified: {
          type: "boolean",
          fieldName: "twoFactorVerified",
          required: false,
          returned: true,
          input: false,
          defaultValue: false,
        },
      },
      // No session cache in a cookie: every session check reads the row, so a
      // revoked or ended session is refused on its next request.
      cookieCache: { enabled: false },
    },
    // Rate limiting configuration for security
    rateLimit: {
      enabled: true,
      // Workers isolates do not share memory. Keep abuse counters in D1 so
      // limits survive isolate churn and apply consistently across the edge.
      storage: "database",
      window: 60, // 60 seconds window
      max: 100, // 100 requests per window for general endpoints
      customRules: {
        // Sign-in has one limit, the dashboard's (apps/api/src/dashboard/auth.ts
        // gateSignIn): wrong passwords per account and per network address.
        // A per-address count of every attempt here held out an office whose
        // staff sign in within the same minute.
        "/sign-in/email": false,
        // Reset links and two-step codes are limited per email and per sign-in
        // challenge by the dashboard (apps/api/src/dashboard/auth.ts), and
        // guessing a code per challenge and per account by Better Auth's
        // two-step plugin. Its per-address count here is only a ceiling far
        // above one office: 5 a minute held out staff signing in together.
        "/request-password-reset": { window: 300, max: 60 },
        "/two-factor/*": { window: 60, max: 60 },
        // Disable rate limiting for session checks
        "/get-session": false,
      },
    },
    // An authenticator code signs in only while the authenticator is the account's method.
    hooks: { before: onlyTheAuthenticatorInUse(db) },
    // Advanced configuration for Cloudflare
    advanced: {
      ipAddress: {
        // Use Cloudflare's header for real IP address
        ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
        // Limit IPv6 by /64 subnet to prevent bypass attacks
        ipv6Subnet: 64,
      },
      // Session cookies are scoped to the dashboard base path so a prefixed
      // dashboard never sends them to the storefront on a shared host.
      defaultCookieAttributes: {
        path: dashboardBasePath || "/",
      },
    },
    plugins: [
      twoFactor({
        issuer: appName,
        // Who has a password proves it; who has none here (the sign-in service has it) has none to prove.
        allowPasswordless: true,
        totpOptions: {
          digits: 6,
          period: 30,
        },
        backupCodeOptions: {
          length: 10,
          amount: 10,
          storeBackupCodes: createTwoFactorRecoveryCodeStorage(secret),
          customBackupCodesGenerate: generateRecoveryCodes,
        },
        otpOptions: {
          async sendOTP({ user, otp }, ctx) {
            try {
              // The email says why the code came: turning two-step on, a sign-in, or a change.
              const purpose = await twoStepCodePurpose(user, ctx);
              const message = staffTwoStepCodeEmail({ store: await readStoreName(db), name: user.name, code: otp, purpose });
              await sendCodeEmail(db, { startedBy: "staff", to: user.email, ...message }, emailRuntimeContext, { askAlways: true });
              return;
            } catch (error) {
              const failure = sendFailureOf(error);
              // The code may still arrive.
              if (mayHaveGone(failure)) return;
              console.error("[auth] Staff two-step code not sent", { code: failure.code });
            }
            options.onStaffCodeNotSent?.();
          },
          // OTP expires in 5 minutes
          period: 5,
        },
      }),
      admin({
        defaultRole: "user",
        adminRoles: ["admin"],
        // Sign-in answers a suspended staff member with this and the stable code BANNED_USER.
        bannedUserMessage: "Your access to this store is suspended. Contact the store owner.",
      }),
      identityHandoff({
        db,
        config: handoffConfig,
        hmacSecret: readString(env, "IDENTITY_HANDOFF_SECRET"),
        dashboardUrl,
      }),
    ],
    // Staff sign in on the dashboard only; the storefront's buyers have their own sessions (customer-auth).
    trustedOrigins: baseURL ? [baseURL] : [],
  });
}

// Type for the auth instance
export type Auth = ReturnType<typeof createAuth>;

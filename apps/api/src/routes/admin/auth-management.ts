import { randomString } from "@scalius/shared/random";
// src/server/routes/admin/auth-management.ts
// Admin OpenAPI routes for auth management (users, profile, 2FA, setup).

import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import { ADMIN_SETUP_TOKEN_HEADER } from "@scalius/shared/setup-token";
import { settingsMirror } from "@scalius/core/settings-store";
import { inJsonArray } from "@scalius/core/utils/in-json-array";
import { and, desc, eq, gt, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { getCookies, parseSetCookieHeader, splitSetCookieHeader } from "better-auth/cookies";
import {
    buildBatchGuard,
    chunkInsertRowsForD1,
    isBatchGuardError,
    safeBatch,
    type Database,
} from "@scalius/database/client";
import {
    adminInvitations,
    permissions,
    rolePermissions,
    roles,
    scannerTokenClaims,
    session as sessionTable,
    twoFactor as twoFactorTable,
    user,
    userPermissions,
    userRoles,
    verification,
} from "@scalius/database/schema";
import {
    adminPrincipalExists,
} from "@scalius/core/auth/admin-setup";
import { noDeletingMediaReferences } from "@scalius/core/modules/media-references";
import {
    deleteStaffPreferencesStatement,
    readStaffLanguage,
    readStaffShortcuts,
    STAFF_LANGUAGES,
    STAFF_SHORTCUT_PATH_MAX_LENGTH,
    writeStaffLanguage,
    writeStaffShortcuts,
} from "@scalius/core/modules/settings";
import {
    AUTH_PASSWORD_MAX_LENGTH,
    AUTH_PASSWORD_MIN_LENGTH,
    claimAdminSetup,
    completeAdminSetupClaimWithCredentialIdentity,
    completeAdminSetupClaimWithUserPromotion,
    createInvitedAdminCredentialAccount,
    createAuth,
    enforceAdminSetupRateLimit,
    isCredentialIdentityConflictError,
    markAdminSetupClaimCompleted,
    markAdminSetupClaimFailed,
    prepareCredentialIdentity,
    createPendingEmailMethodChallenge,
    authenticatorAllowed,
    createPendingTotpMethodChallenge,
    getTwoFactorMethodChallengeIdentifier,
    readPendingTwoFactorMethodChallenge,
    sendStaffPasswordChangedEmail,
    sendStaffTwoStepOffEmail,
    INVITATION_MACHINE,
    invitationCan,
    type ClaimedAdminSetup,
} from "@scalius/core/auth";
import { RESET_LINK_PREFIX, RESET_TOKEN_MARKER_TTL_MS, liveResetTokenHash, resetTokenMarkerIdentifierForHash } from "@scalius/core/auth/reset-token-markers";
import { createScannerTokenClaim } from "@scalius/core/auth/scanner-token-claims";
import { SCANNER_TOKEN_TTL_SECONDS } from "@scalius/shared/scanner-auth";

import { ok, created } from "../../utils/api-response";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { getClientNetworkForLog, getTrustedClientIp } from "../../utils/client-ip";
import { staffProofs } from "../../utils/staff-proofs";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { AppError, RateLimitError, UnauthorizedError, ForbiddenError, NotFoundError, ValidationError, ConflictError, ServiceUnavailableError } from "../../utils/api-error";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  messageResponse,
  serviceUnavailableResponse,
  successEnvelope,
} from "../../schemas/responses";
import {
    createAccountSessionCommandIdFactory,
    presentAccountSession,
} from "./account-session-presentation";
import { delegatingUser } from "./delegation";
import { STORE_NAME_MAX_LENGTH, applyStoreSetup } from "@scalius/core/modules/onboarding";
import { TIME_ZONE_MAX_LENGTH, isValidTimeZone } from "@scalius/shared/commerce-time";
import { UNIT_SYSTEMS, WEIGHT_UNITS } from "@scalius/shared/store-defaults";
import { rebuildCatalogProjectionsAfterWrite } from "../../background/catalog";
import { startsWithText } from "@scalius/core/utils/text-match";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
const app = adminRouter();
const ADMIN_USER_ENRICHMENT_CHUNK_SIZE = 90;
const ADMIN_USER_PAGE_LIMIT = 2;
const ADMIN_USER_ROLE_LIMIT = 20;
const ADMIN_USER_OVERRIDE_LIMIT = 100;

type BetterAuthHeaders = Headers & { getSetCookie?: () => string[] };
type BetterAuthHeadersResult<T> = { response: T; headers?: Headers };

function getSetCookieValues(headers?: Headers): string[] {
    if (!headers) return [];
    const headersWithCookies = headers as BetterAuthHeaders;
    if (typeof headersWithCookies.getSetCookie === "function") {
        return headersWithCookies.getSetCookie();
    }
    return splitSetCookieHeader(headers.get("set-cookie") ?? "");
}

function appendBetterAuthSetCookies(c: Parameters<typeof ok>[0], headers?: Headers): void {
    for (const cookie of getSetCookieValues(headers)) {
        c.header("Set-Cookie", cookie, { append: true });
    }
}

function getAuthSessionCookieName(auth: unknown): string {
    const options = (auth as { options?: Parameters<typeof getCookies>[0] }).options;
    if (!options) return "better-auth.session_token";
    return getCookies(options).sessionToken.name;
}

function getSessionTokenFromSetCookie(headers: Headers | undefined, auth: unknown): string | undefined {
    const cookieNames = new Set([
        getAuthSessionCookieName(auth),
        "better-auth.session_token",
        "__Secure-better-auth.session_token",
    ]);

    for (const cookie of getSetCookieValues(headers)) {
        const parsed = parseSetCookieHeader(cookie);
        for (const name of cookieNames) {
            const rawValue = parsed.get(name)?.value;
            const token = rawValue?.split(".")[0];
            if (token) return token;
        }
    }
    return undefined;
}

function generateBootstrapPassword(length = 32): string {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*";
    return randomString(chars, length);
}

const TWO_FACTOR_LOCKOUT_SECONDS = 15 * 60;

/** A wrong, expired or used second-factor code: the person can retry, so never a 5xx. */
function twoFactorCodeRejected(cause?: unknown): AppError {
    const code = (cause as { body?: { code?: unknown } } | undefined)?.body?.code;
    if (code === "ACCOUNT_TEMPORARILY_LOCKED") {
        // Better Auth's two-step lockout: 15 minutes (its default accountLockout.durationSeconds, which the store keeps).
        return new RateLimitError("Too many wrong codes. Try again in 15 minutes", TWO_FACTOR_LOCKOUT_SECONDS, undefined, "TWO_FACTOR_LOCKED");
    }
    return code === "OTP_HAS_EXPIRED" || code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"
        ? new AppError(400, "TWO_FACTOR_CODE_EXPIRED", "The code expired. Send a new code")
        : new AppError(400, "TWO_FACTOR_CODE_INVALID", "The verification code is wrong");
}

function twoFactorSetupExpired(): AppError {
    return new AppError(400, "TWO_FACTOR_SETUP_EXPIRED", "The two-step setup expired. Start again");
}

function adminPrincipalPredicate() {
    return or(
        eq(user.role, "admin"),
        eq(user.isSuperAdmin, true),
        isNotNull(userRoles.id),
        isNotNull(userPermissions.id),
    );
}

function createOpaqueScannerToken(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return `sct_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

// ─────────────────────────────────────────
// Admin Users Management
// ─────────────────────────────────────────

const adminUserSchema = z.object({
    id: z.string().max(100),
    name: z.string().max(100),
    email: z.string().max(320),
    emailVerified: z.boolean(),
    image: z.string().max(2048).nullable(),
    twoFactorEnabled: z.boolean(),
    mustChangePassword: z.boolean(),
    mustEnrollTwoFactor: z.boolean(),
    suspended: z.boolean(),
    invitation: z.object({
        status: z.enum(["pending", "expired", "delivery_failed"]),
        expiresAt: z.string().nullable(),
        lastSentAt: z.string().nullable(),
    }).nullable(),
    isSuperAdmin: z.boolean(),
    createdAt: z.union([z.string(), z.number()]),
    roles: z.array(z.object({
        id: z.string().max(100),
        name: z.string().max(50),
        displayName: z.string().max(100),
    })).max(ADMIN_USER_ROLE_LIMIT),
    rolesTruncated: z.boolean(),
    overrides: z.object({
        grants: z.array(z.string().max(150)).max(ADMIN_USER_OVERRIDE_LIMIT),
        denials: z.array(z.string().max(150)).max(ADMIN_USER_OVERRIDE_LIMIT),
    }),
    overridesTruncated: z.boolean(),
});

const listUsersRoute = createRoute({
    method: "get",
    path: "/users",
    operationId: "dashboard.team.users.list",
    // =============================================
    // Auth Management API (admin user CRUD, 2FA, profile)
    // =============================================
    permission: { anyOf: [PERMISSIONS.TEAM_VIEW, PERMISSIONS.TEAM_MANAGE, PERMISSIONS.TEAM_MANAGE_ROLES] },
    agent: { stability: "internal" },
    when: "Use when listing staff members and their roles.",
    tags: ["Admin - Auth Management"],
    summary: "List all admin users",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).default(1),
            limit: z.coerce.number().int().min(1).max(ADMIN_USER_PAGE_LIMIT).default(ADMIN_USER_PAGE_LIMIT),
        }),
    },
    responses: {
        200: jsonResponse("Admin user list", successEnvelope(z.object({
            users: z.array(adminUserSchema),
            pagination: z.object({
                page: z.number().int().min(1),
                limit: z.number().int().min(1).max(ADMIN_USER_PAGE_LIMIT),
                hasMore: z.boolean(),
            }),
        }))),
        ...errorResponses,
    }
});

app.openapi(listUsersRoute, async (c) => {
    try {
        const db = c.get("db");
        const { page, limit } = c.req.valid("query");

        const adminUserRows = await db
            .selectDistinct({
                id: user.id,
                name: user.name,
                email: user.email,
                emailVerified: user.emailVerified,
                image: user.image,
                twoFactorEnabled: user.twoFactorEnabled,
                mustChangePassword: user.mustChangePassword,
                mustEnrollTwoFactor: user.mustEnrollTwoFactor,
                banned: user.banned,
                banExpires: user.banExpires,
                invitationId: adminInvitations.id,
                invitationStatus: adminInvitations.status,
                invitationDeliveryStatus: adminInvitations.deliveryStatus,
                invitationExpiresAt: adminInvitations.expiresAt,
                invitationLastSentAt: adminInvitations.lastSentAt,
                isSuperAdmin: user.isSuperAdmin,
                createdAt: user.createdAt
            })
            .from(user)
            .leftJoin(userRoles, eq(userRoles.userId, user.id))
            .leftJoin(userPermissions, and(
                eq(userPermissions.userId, user.id),
                eq(userPermissions.granted, true),
            ))
            .leftJoin(adminInvitations, eq(adminInvitations.userId, user.id))
            .where(adminPrincipalPredicate())
            .orderBy(desc(user.createdAt), desc(user.id))
            .limit(limit + 1)
            .offset((page - 1) * limit);
        const hasMore = adminUserRows.length > limit;
        const adminUsers = adminUserRows.slice(0, limit);

        const rolesByUserId = new Map<string, Array<{
            id: string;
            name: string;
            displayName: string;
        }>>();
        const overridesByUserId = new Map<string, Array<{
            permissionName: string;
            granted: boolean;
        }>>();
        const adminUserIds = adminUsers.map(({ id }) => id);
        for (
            let offset = 0;
            offset < adminUserIds.length;
            offset += ADMIN_USER_ENRICHMENT_CHUNK_SIZE
        ) {
            const userIds = adminUserIds.slice(
                offset,
                offset + ADMIN_USER_ENRICHMENT_CHUNK_SIZE,
            );
            const [roleRows = [], overrideRows = []] = await safeBatch(db, [
                db
                    .select({
                        userId: userRoles.userId,
                        id: roles.id,
                        name: roles.name,
                        displayName: roles.displayName
                    })
                    .from(userRoles)
                    .innerJoin(roles, eq(userRoles.roleId, roles.id))
                    .where(inArray(userRoles.userId, userIds)),
                db
                    .select({
                        userId: userPermissions.userId,
                        permissionName: permissions.name,
                        granted: userPermissions.granted
                    })
                    .from(userPermissions)
                    .innerJoin(permissions, eq(userPermissions.permissionId, permissions.id))
                    .where(inArray(userPermissions.userId, userIds)),
            ] as const);

            for (const row of roleRows) {
                const existing = rolesByUserId.get(row.userId) ?? [];
                existing.push({
                    id: row.id,
                    name: row.name,
                    displayName: row.displayName,
                });
                rolesByUserId.set(row.userId, existing);
            }
            for (const row of overrideRows) {
                const existing = overridesByUserId.get(row.userId) ?? [];
                existing.push({
                    permissionName: row.permissionName,
                    granted: row.granted,
                });
                overridesByUserId.set(row.userId, existing);
            }
        }

        const nowMs = Date.now();
        const usersWithRoles = adminUsers.map((adminUser) => {
            const allUserRoles = rolesByUserId.get(adminUser.id) ?? [];
            const userRoleData = allUserRoles.slice(0, ADMIN_USER_ROLE_LIMIT).map((role) => ({
                id: role.id.slice(0, 100),
                name: role.name.slice(0, 50),
                displayName: role.displayName.slice(0, 100),
            }));
            const allOverrides = overridesByUserId.get(adminUser.id) ?? [];
            const overrides = allOverrides.slice(0, ADMIN_USER_OVERRIDE_LIMIT);

            const grants = overrides.filter((o) => o.granted).map((o) => o.permissionName);
            const denials = overrides.filter((o) => !o.granted).map((o) => o.permissionName);

            const {
                banned,
                banExpires,
                invitationId,
                invitationStatus,
                invitationDeliveryStatus,
                invitationExpiresAt,
                invitationLastSentAt,
                ...publicAdminUser
            } = adminUser;
            const banExpiresAt = banExpires instanceof Date
                ? banExpires.getTime()
                : Number(banExpires ?? 0) * 1000;
            const pendingInvitation = invitationId
                && invitationStatus === "pending"
                && publicAdminUser.mustChangePassword;
            const invitationExpiryMs = invitationExpiresAt instanceof Date
                ? invitationExpiresAt.getTime()
                : Number(invitationExpiresAt ?? 0) * 1000;
            const invitation = pendingInvitation
                ? {
                    status: invitationDeliveryStatus === "failed"
                        ? "delivery_failed" as const
                        : invitationExpiresAt && invitationExpiryMs <= nowMs
                            ? "expired" as const
                            : "pending" as const,
                    expiresAt: invitationExpiresAt
                        ? new Date(invitationExpiryMs).toISOString()
                        : null,
                    lastSentAt: invitationLastSentAt
                        ? new Date(
                            invitationLastSentAt instanceof Date
                                ? invitationLastSentAt.getTime()
                                : Number(invitationLastSentAt) * 1000,
                        ).toISOString()
                        : null,
                }
                : null;

            return {
                ...publicAdminUser,
                id: publicAdminUser.id.slice(0, 100),
                name: publicAdminUser.name.slice(0, 100),
                email: publicAdminUser.email.slice(0, 320),
                image: publicAdminUser.image?.slice(0, 2048) ?? null,
                suspended: Boolean(banned && (!banExpires || banExpiresAt > nowMs)),
                invitation,
                roles: userRoleData,
                rolesTruncated: allUserRoles.length > userRoleData.length,
                overrides: {
                    grants: grants.map((name) => name.slice(0, 150)),
                    denials: denials.map((name) => name.slice(0, 150)),
                },
                overridesTruncated: allOverrides.length > overrides.length,
            };
        });

        return ok(c, {
            users: usersWithRoles,
            pagination: { page, limit, hasMore },
        });
    } catch (error: unknown) {
        console.error("Get admin users error:", error);
        throw error;
    }
});

const createAdminSchema = z.object({
    name: z.string().min(1).max(100),
    email: z.string().email().max(320),
    roleId: z.string().min(1, "Choose a role").max(100)
});

const createUserRoute = createRoute({
    method: "post",
    path: "/users",
    operationId: "dashboard.team.users.invite",
    permission: PERMISSIONS.TEAM_MANAGE,
    agent: { risk: "security", openWorld: true, batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when inviting a new staff member or admin by email (then assign a role).",
    tags: ["Admin - Auth Management"],
    summary: "Create a new admin user",
    request: { body: jsonBody(createAdminSchema) },
    responses: {
        201: jsonResponse("Admin user created", successEnvelope(z.object({
            message: z.string(),
            user: z.object({ id: z.string(), name: z.string(), email: z.string() }),
            emailFailed: z.boolean().optional(),
            onboardingRequired: z.boolean(),
        }))),
        ...errorResponses,
        409: conflictResponse,
        503: serviceUnavailableResponse,
    }
});

app.openapi(createUserRoute, async (c) => {
    try {
        const db = c.get("db");
        const sessionUser = c.get("user");
        const env = c.env;
        const auth = createAuth(env, { appProviders: requestAppProviders(c) });

        const { name, email, roleId } = c.req.valid("json");
        const normalizedEmail = email.trim().toLowerCase();

        if (!env.BETTER_AUTH_URL && !env.PUBLIC_API_BASE_URL) {
            throw new ValidationError("BETTER_AUTH_URL or PUBLIC_API_BASE_URL must be configured");
        }

        const selectedRole = await db
            .select({ id: roles.id, name: roles.name })
            .from(roles)
            .where(eq(roles.id, roleId))
            .get();
        if (!selectedRole) throw new ValidationError("Selected role does not exist");

        const delegator = delegatingUser(c);
        if (selectedRole.name === "super_admin" && !delegator.isSuperAdmin) {
            throw new ForbiddenError("Only the store owner can assign the Super Admin role");
        }

        const callerPermissions = c.get("adminPermissions");
        if (!delegator.isSuperAdmin) {
            const selectedRolePermissions = await db
                .select({ name: permissions.name })
                .from(rolePermissions)
                .innerJoin(
                    permissions,
                    eq(rolePermissions.permissionId, permissions.id),
                )
                .where(eq(rolePermissions.roleId, roleId));
            const exceedsCallerAuthority = selectedRolePermissions.some(
                ({ name: permissionName }) => !callerPermissions.has(permissionName),
            );
            if (exceedsCallerAuthority) {
                throw new ForbiddenError(
                    "You cannot assign a role with permissions you do not have",
                );
            }
        }

        const existingUser = await db
            .select({ id: user.id })
            .from(user)
            .where(eq(user.email, normalizedEmail))
            .get();
        if (existingUser) throw new ConflictError("A user with this email already exists");

        const bootstrapPassword = generateBootstrapPassword();
        const credential = await prepareCredentialIdentity({
            name,
            email: normalizedEmail,
            password: bootstrapPassword,
        }, { pepperKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>) });
        const createdAdmin = await createInvitedAdminCredentialAccount(
            db,
            credential,
            {
                invitedByUserId: sessionUser.id,
                roleId,
            },
        );

        let emailFailed = false;
        try {
            await auth.api.requestPasswordReset({
                headers: c.req.raw.headers,
                body: {
                    email: createdAdmin.email,
                    redirectTo: "/auth/reset-password",
                },
            });
        } catch {
            console.warn("[Auth management] Administrator setup email delivery failed");
            emailFailed = true;
            await db
                .update(adminInvitations)
                .set({
                    deliveryStatus: "failed",
                    expiresAt: null,
                    updatedAt: new Date(),
                })
                .where(eq(adminInvitations.id, createdAdmin.invitationId));
        }

        if (emailFailed) {
            return created(c, {
                message: "Admin user created but the setup email failed to send. The account is blocked until the password reset flow is completed and 2FA is enabled.",
                user: { id: createdAdmin.userId, name: credential.name, email: createdAdmin.email },
                emailFailed: true,
                onboardingRequired: true,
            });
        }

        return created(c, {
            message: "Admin user created successfully. A secure setup link has been sent.",
            user: { id: createdAdmin.userId, name: credential.name, email: createdAdmin.email },
            onboardingRequired: true,
        });
    } catch (error: unknown) {
        console.error("Create admin user error:", error);
        throw error;
    }
});

const resendAdminSetupRoute = createRoute({
    method: "post",
    path: "/users/{id}/resend-setup",
    operationId: "dashboard.team.users.resend_invitation",
    permission: PERMISSIONS.TEAM_MANAGE,
    agent: { risk: "security", openWorld: true, batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when an invited staff member needs their setup link again.",
    tags: ["Admin - Auth Management"],
    summary: "Resend an invited administrator's password setup link",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Setup link sent", messageResponse), ...errorResponses, 409: conflictResponse, 503: serviceUnavailableResponse },
});

app.openapi(resendAdminSetupRoute, async (c) => {
    const db = c.get("db");
    const { id: userId } = c.req.valid("param");
    const env = c.env;

    if (!env.BETTER_AUTH_URL && !env.PUBLIC_API_BASE_URL) {
        throw new ValidationError("BETTER_AUTH_URL or PUBLIC_API_BASE_URL must be configured");
    }

    const invitedUser = await db
        .select({
            id: user.id,
            email: user.email,
            mustChangePassword: user.mustChangePassword,
            invitationId: adminInvitations.id,
            invitationStatus: adminInvitations.status,
        })
        .from(user)
        .leftJoin(adminInvitations, eq(adminInvitations.userId, user.id))
        .where(eq(user.id, userId))
        .get();

    if (!invitedUser) throw new NotFoundError("Administrator not found");

    const targetAdminPrincipal = await db
        .selectDistinct({ id: user.id })
        .from(user)
        .leftJoin(userRoles, eq(userRoles.userId, user.id))
        .leftJoin(userPermissions, and(
            eq(userPermissions.userId, user.id),
            eq(userPermissions.granted, true),
        ))
        .where(and(eq(user.id, userId), adminPrincipalPredicate()));

    if (targetAdminPrincipal.length === 0) {
        throw new ValidationError("Can only resend setup for administrator accounts");
    }
    // A page opened before the invitee accepted (or the invite was cancelled)
    // still offers Resend: the state moved on, so this is a conflict.
    if (!invitedUser.mustChangePassword) {
        throw new ConflictError("They already accepted the invite, so there is nothing to resend.");
    }
    if (!invitedUser.invitationId || invitedUser.invitationStatus !== "pending") {
        throw new ConflictError("There is no pending invite to resend.");
    }

    const auth = createAuth(env, { appProviders: requestAppProviders(c) });
    try {
        await auth.api.requestPasswordReset({
            headers: c.req.raw.headers,
            body: {
                email: invitedUser.email,
                redirectTo: "/auth/reset-password",
            },
        });
    } catch {
        await db
            .update(adminInvitations)
            .set({
                deliveryStatus: "failed",
                expiresAt: null,
                updatedAt: new Date(),
            })
            .where(eq(adminInvitations.id, invitedUser.invitationId));
        throw new ServiceUnavailableError("The setup email could not be sent. Check email delivery and try again.");
    }

    return ok(c, { message: "A new secure setup link was sent" });
});

const deleteUserRoute = createRoute({
    method: "delete",
    path: "/users/{id}",
    operationId: "dashboard.team.users.revoke_invitation",
    permission: PERMISSIONS.TEAM_MANAGE,
    agent: { risk: "destructive", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when cancelling an unfinished staff invitation.",
    tags: ["Admin - Auth Management"],
    summary: "Revoke an unfinished administrator invitation",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("User deleted", messageResponse), ...errorResponses, 409: conflictResponse }
});

app.openapi(deleteUserRoute, async (c) => {
    try {
        const db = c.get("db");
        const sessionUser = c.get("user");
        const { id: userId } = c.req.valid("param");

        if (userId === sessionUser.id) {
            throw new ValidationError("You cannot delete your own account");
        }

        const userToDelete = await db.select({
            id: user.id,
            role: user.role,
            isSuperAdmin: user.isSuperAdmin,
            mustChangePassword: user.mustChangePassword,
            invitationId: adminInvitations.id,
            invitationStatus: adminInvitations.status,
        }).from(user)
            .leftJoin(adminInvitations, eq(adminInvitations.userId, user.id))
            .where(eq(user.id, userId)).get();
        if (!userToDelete) throw new NotFoundError("User not found");
        if (userToDelete.isSuperAdmin) throw new ValidationError("Cannot delete a super admin user");
        // A page opened before the invitee accepted still offers Cancel invite: the
        // state moved on, so the answer is a conflict the dashboard explains.
        if (!userToDelete.mustChangePassword) {
            throw new ConflictError("They already accepted the invite, so it can't be cancelled. Suspend or remove their access instead.");
        }
        if (!userToDelete.invitationId || userToDelete.invitationStatus !== "pending") {
            throw new ConflictError("There is no pending invite to cancel.");
        }

        const targetAdminPrincipal = await db
            .selectDistinct({ id: user.id })
            .from(user)
            .leftJoin(userRoles, eq(userRoles.userId, user.id))
            .leftJoin(userPermissions, and(
                eq(userPermissions.userId, user.id),
                eq(userPermissions.granted, true),
            ))
            .where(and(eq(user.id, userId), adminPrincipalPredicate()));
        if (targetAdminPrincipal.length === 0) throw new ValidationError("Can only delete admin users through this endpoint");

        const adminCount = await db
            .selectDistinct({ id: user.id })
            .from(user)
            .leftJoin(userRoles, eq(userRoles.userId, user.id))
            .leftJoin(userPermissions, and(
                eq(userPermissions.userId, user.id),
                eq(userPermissions.granted, true),
            ))
            .where(adminPrincipalPredicate());
        if (adminCount.length <= 1) throw new ValidationError("Cannot delete the last admin user");

        const revokedAt = new Date();
        // The invite's links now say "cancelled" rather than "expired".
        const liveLinks = (await db.select({ id: verification.id, identifier: verification.identifier })
            .from(verification)
            .where(and(eq(verification.value, userId), startsWithText(verification.identifier, RESET_LINK_PREFIX))))
            .flatMap((row) => {
                const tokenHash = liveResetTokenHash(row.identifier);
                return tokenHash ? [{ id: row.id, tokenHash }] : [];
            });
        const cancelledMarkers = liveLinks.map(({ tokenHash }) => ({
            id: crypto.randomUUID(),
            identifier: resetTokenMarkerIdentifierForHash("cancelled", tokenHash),
            value: userToDelete.invitationId!,
            expiresAt: new Date(revokedAt.getTime() + RESET_TOKEN_MARKER_TTL_MS),
            createdAt: revokedAt,
            updatedAt: revokedAt,
        }));
        // The invitee may accept (set a password) between the reads above and
        // this batch: the pending state is checked again with the writes, so a
        // just-accepted administrator is never deleted.
        const stillPending = buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${user}
            WHERE ${user.id} = ${userId}
              AND ${user.mustChangePassword} = ${true}
              AND ${user.isSuperAdmin} = ${false}
        ) AND EXISTS (
            SELECT 1 FROM ${adminInvitations}
            WHERE ${adminInvitations.id} = ${userToDelete.invitationId}
              AND ${adminInvitations.userId} = ${userId}
              AND ${adminInvitations.status} = 'pending'
        )`, "ADMIN_INVITATION_REVOKE_CONFLICT");
        await safeBatch(db, [
            stillPending,
            ...(liveLinks.length ? [
                db.delete(verification).where(inJsonArray(verification.id, liveLinks.map(({ id }) => id))),
                ...chunkInsertRowsForD1(cancelledMarkers, (row) => db.insert(verification).values(row))
                    .map((rows) => db.insert(verification).values(rows)),
            ] : []),
            db.update(adminInvitations)
                .set({
                    status: INVITATION_MACHINE.moves.revoke.to,
                    userId: null,
                    revokedAt,
                    updatedAt: revokedAt,
                })
                .where(and(
                    eq(adminInvitations.id, userToDelete.invitationId),
                    invitationCan("revoke"),
                )),
            deleteStaffPreferencesStatement(db, userId),
            db.delete(user).where(eq(user.id, userId)),
        ]);

        return ok(c, { message: "Administrator invitation revoked" });
    } catch (error: unknown) {
        if (isBatchGuardError(error, "ADMIN_INVITATION_REVOKE_CONFLICT")) {
            throw new ConflictError("They accepted the invite before it could be cancelled. Suspend or remove their access instead.");
        }
        console.error("Delete admin user error:", error);
        throw error;
    }
});

const setAdminSuspensionRoute = createRoute({
    method: "post",
    path: "/users/{id}/suspension",
    operationId: "dashboard.team.users.set_suspension",
    permission: PERMISSIONS.TEAM_MANAGE,
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when suspending or reactivating a staff member.",
    tags: ["Admin - Auth Management"],
    summary: "Suspend or reactivate an administrator",
    request: { params: z.object({ id: z.string() }), body: jsonBody(z.object({ suspended: z.boolean() })) },
    responses: {
        200: jsonResponse("Administrator suspension updated", successEnvelope(z.object({
            message: z.string(),
            suspended: z.boolean(),
        }))),
        ...errorResponses,
        409: conflictResponse,
    },
});

app.openapi(setAdminSuspensionRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = c.get("user");
    const { id: userId } = c.req.valid("param");
    const { suspended } = c.req.valid("json");

    if (userId === sessionUser.id) {
        throw new ValidationError("You cannot suspend your own account");
    }

    const target = await db
        .select({
            id: user.id,
            isSuperAdmin: user.isSuperAdmin,
            banned: user.banned,
        })
        .from(user)
        .where(eq(user.id, userId))
        .get();
    if (!target) throw new NotFoundError("Administrator not found");
    if (target.isSuperAdmin) {
        throw new ValidationError("The store owner cannot be suspended");
    }

    const targetAdminPrincipal = await db
        .selectDistinct({ id: user.id })
        .from(user)
        .leftJoin(userRoles, eq(userRoles.userId, user.id))
        .leftJoin(userPermissions, and(
            eq(userPermissions.userId, user.id),
            eq(userPermissions.granted, true),
        ))
        .where(and(eq(user.id, userId), adminPrincipalPredicate()));
    if (targetAdminPrincipal.length === 0) {
        throw new ValidationError("Can only change access for administrator accounts");
    }

    if (target.banned === suspended) {
        return ok(c, {
            message: suspended ? "Administrator is already suspended" : "Administrator is already active",
            suspended,
        });
    }

    const changedAt = new Date();
    if (!suspended) {
        await db
            .update(user)
            .set({
                banned: false,
                banReason: null,
                banExpires: null,
                updatedAt: changedAt,
            })
            .where(and(eq(user.id, userId), eq(user.banned, true)));

        return ok(c, {
            message: "Administrator access restored",
            suspended: false,
        });
    }

    const otherActiveAdmins = await db
        .selectDistinct({ id: user.id })
        .from(user)
        .leftJoin(userRoles, eq(userRoles.userId, user.id))
        .leftJoin(userPermissions, and(
            eq(userPermissions.userId, user.id),
            eq(userPermissions.granted, true),
        ))
        .where(and(
            ne(user.id, userId),
            eq(user.banned, false),
            eq(user.mustChangePassword, false),
            or(
                eq(user.mustEnrollTwoFactor, false),
                eq(user.twoFactorEnabled, true),
            ),
            adminPrincipalPredicate(),
        ));
    if (otherActiveAdmins.length === 0) {
        throw new ValidationError("Cannot suspend the last active administrator");
    }

    const authorityGuard = buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${user}
        WHERE ${user.id} = ${userId}
          AND ${user.isSuperAdmin} = ${false}
          AND ${user.banned} = ${false}
    ) AND EXISTS (
        SELECT 1 FROM ${user} AS other_admin
        LEFT JOIN ${userRoles} AS other_user_roles
          ON other_user_roles.user_id = other_admin.id
        LEFT JOIN ${userPermissions} AS other_user_permissions
          ON other_user_permissions.user_id = other_admin.id
         AND other_user_permissions.granted = ${true}
        WHERE other_admin.id <> ${userId}
          AND other_admin.banned = ${false}
          AND other_admin.must_change_password = ${false}
          AND (
            other_admin.must_enroll_two_factor = ${false}
            OR other_admin.two_factor_enabled = ${true}
          )
          AND (
            other_admin.role = 'admin'
            OR other_admin.is_super_admin = ${true}
            OR other_user_roles.id IS NOT NULL
            OR other_user_permissions.id IS NOT NULL
          )
    )`, "ADMIN_SUSPENSION_CONFLICT");

    try {
        await safeBatch(db, [
            authorityGuard,
            db.update(user)
                .set({
                    banned: true,
                    banReason: "Store access suspended by an administrator",
                    banExpires: null,
                    updatedAt: changedAt,
                })
                .where(and(eq(user.id, userId), eq(user.banned, false))),
            db.delete(sessionTable).where(eq(sessionTable.userId, userId)),
            // Phones they paired as scanners stop with their sign-in.
            db.delete(scannerTokenClaims).where(eq(scannerTokenClaims.adminId, userId)),
        ]);
    } catch (error) {
        if (isBatchGuardError(error, "ADMIN_SUSPENSION_CONFLICT")) {
            throw new ConflictError("Administrator access changed. Refresh the team list and try again");
        }
        throw error;
    }

    return ok(c, {
        message: "Administrator suspended and signed out",
        suspended: true,
    });
});

// ── Remove staff (settings/users; owned by the permissions slice) ──
// Ends sign-in and access for good while their name stays on history.

const removeStaffRoute = createRoute({
    method: "post",
    path: "/users/{id}/remove",
    operationId: "dashboard.team.users.remove",
    permission: PERMISSIONS.TEAM_MANAGE,
    agent: { risk: "destructive", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when removing a staff member's access for good.",
    tags: ["Admin - Auth Management"],
    summary: "Remove a staff member",
    description: "Permanently ends the person's sign-in and access (sessions, password, two-step, roles, permissions). Their name stays on orders and history. The store owner and yourself can't be removed.",
    request: { params: z.object({ id: z.string().max(100) }) },
    responses: { 200: jsonResponse("Staff member removed", messageResponse), ...errorResponses, 409: conflictResponse },
});

app.openapi(removeStaffRoute, async (c) => {
    const { id: userId } = c.req.valid("param");
    const { removeStaffMember } = await import("@scalius/core/auth/rbac/staff-removal");
    await removeStaffMember(c.get("db"), { actorId: c.get("user").id, userId });
    return ok(c, { message: "Staff member removed" });
});

// ─────────────────────────────────────────
// Profile & Password
// ─────────────────────────────────────────

const changePasswordSchema = z.object({
    currentPassword: z.string().min(1).max(AUTH_PASSWORD_MAX_LENGTH),
    newPassword: z.string()
        .min(AUTH_PASSWORD_MIN_LENGTH, `New password must be at least ${AUTH_PASSWORD_MIN_LENGTH} characters`)
        .max(AUTH_PASSWORD_MAX_LENGTH, `New password must be at most ${AUTH_PASSWORD_MAX_LENGTH} characters`)
});

const changePasswordRoute = createRoute({
    method: "post",
    path: "/change-password",
    operationId: "dashboard.account.password_change",
    permission: { allowAnyAdmin: true },
    agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, stability: "internal" },
    tags: ["Admin - Auth Management"],
    summary: "Change current user password",
    request: { body: jsonBody(changePasswordSchema) },
    responses: { 200: jsonResponse("Password changed", messageResponse), ...errorResponses }
});

app.openapi(changePasswordRoute, async (c) => {
    const session = c.get("session");
    const sessionUser = c.get("user");
    const db = c.get("db");
    const auth = createAuth(c.env, { appProviders: requestAppProviders(c) });
    const proofs = await staffProofs(c.env, c.get("db"), auth, sessionUser.id);
    const { currentPassword, newPassword } = c.req.valid("json");

    if (!session) {
        throw new UnauthorizedError("No active session found");
    }

    const wrongCurrentPassword = () => new AppError(400, "PASSWORD_INCORRECT", "Current password is incorrect");
    if (newPassword === currentPassword) {
        // Say "reused" only once the current password is proven, so this never confirms a guess.
        const proof = await proofs.verifyPassword({
            headers: c.req.raw.headers,
            body: { password: currentPassword },
        }).catch(() => null);
        if (proof?.status !== true) throw wrongCurrentPassword();
        throw new AppError(400, "PASSWORD_REUSED", "Choose a password you haven't used here");
    }

    let result: BetterAuthHeadersResult<{ token?: string } | null>;
    try {
        result = await proofs.changePassword({
            headers: c.req.raw.headers,
            body: { currentPassword, newPassword, revokeOtherSessions: true },
            returnHeaders: true,
        }) as BetterAuthHeadersResult<{ token?: string } | null>;
    } catch (error) {
        if ((error as { body?: { code?: unknown } }).body?.code === "INVALID_PASSWORD") throw wrongCurrentPassword();
        throw error;
    }
    appendBetterAuthSetCookies(c, result.headers);

    // Better Auth replaces this browser's session. It already passed two-step
    // verification (the middleware requires it here), so the new session keeps
    // that instead of challenging the person on their next click.
    const rotatedToken = getSessionTokenFromSetCookie(result.headers, auth) ?? result.response?.token;
    const changedAt = new Date();
    await db.batch([
        db.update(user)
            .set({ mustChangePassword: false, updatedAt: changedAt })
            .where(eq(user.id, sessionUser.id)),
        ...(rotatedToken && session.twoFactorVerified === true
            ? [db.update(sessionTable)
                .set({ twoFactorVerified: true, updatedAt: changedAt })
                .where(and(eq(sessionTable.token, rotatedToken), eq(sessionTable.userId, sessionUser.id)))]
            : []),
    ]);

    const notice = sendStaffPasswordChangedEmail({
        db,
        env: c.env as unknown as Record<string, unknown>,
        dashboardUrl: c.env.BETTER_AUTH_URL,
        user: { name: sessionUser.name, email: sessionUser.email },
        appProviders: requestAppProviders(c),
    });
    try {
        c.executionCtx.waitUntil(notice);
    } catch {
        await notice;
    }

    return ok(c, { message: "Password changed successfully" });
});

const updateProfileSchema = z.object({
    name: z.string().min(2, "Name must be at least 2 characters").max(100).optional(),
    image: z.string().url().max(2048).refine((value) => {
        const protocol = new URL(value).protocol;
        return protocol === "https:" || protocol === "http:";
    }, "Profile image must use HTTP or HTTPS").optional().nullable()
});

const updateProfileRoute = createRoute({
    method: "post",
    path: "/update-profile",
    operationId: "dashboard.account.profile_update",
    permission: { allowAnyAdmin: true },
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when the signed-in staff member wants to change their own name or profile details.",
    tags: ["Admin - Auth Management"],
    summary: "Update current user profile",
    request: { body: jsonBody(updateProfileSchema) },
    responses: {
        200: jsonResponse("Profile updated", successEnvelope(z.object({ user: z.object({
            id: z.string().max(100),
            name: z.string().max(100),
            email: z.string().max(320),
            image: z.string().max(2048).nullable(),
        }).nullable().optional() }))),
        ...errorResponses,
    }
});

app.openapi(updateProfileRoute, async (c) => {
    try {
        const db = c.get("db");
        const sessionUser = c.get("user");
        const { name, image } = c.req.valid("json");

        const updateData: { name?: string; image?: string | null; updatedAt: Date } = { updatedAt: new Date() };
        if (name !== undefined) updateData.name = name.trim();
        if (image !== undefined) updateData.image = image;

        const mediaGuard = typeof image === "string" ? noDeletingMediaReferences(image) : undefined;
        const updated = await db.update(user).set(updateData).where(and(
            eq(user.id, sessionUser.id),
            ...(mediaGuard ? [mediaGuard] : []),
        )).returning({ id: user.id }).get();
        if (!updated && mediaGuard) {
            throw new ConflictError("The selected profile image is being deleted. Choose another image and try again.");
        }

        const updatedUser = await db
            .select({ id: user.id, name: user.name, email: user.email, image: user.image })
            .from(user)
            .where(eq(user.id, sessionUser.id))
            .get();

        return ok(c, {
            user: updatedUser
                ? {
                    id: updatedUser.id.slice(0, 100),
                    name: updatedUser.name.slice(0, 100),
                    email: updatedUser.email.slice(0, 320),
                    image: updatedUser.image?.slice(0, 2048) ?? null,
                }
                : null,
        });
    } catch (error: unknown) {
        console.error("Error updating profile:", error);
        throw error;
    }
});

// ── Keyboard shortcuts (per staff member; replaced whole on save) ──

const staffShortcutsPayload = z.object({
    shortcuts: z.record(z.string().max(STAFF_SHORTCUT_PATH_MAX_LENGTH), z.string().max(3)),
    revision: z.number().int().min(0),
});

const getStaffShortcutsRoute = createRoute({
    method: "get",
    path: "/shortcuts",
    operationId: "dashboard.account.shortcuts.get",
    permission: { allowAnyAdmin: true },
    agent: { limits: { response: 16_384 }, stability: "internal" },
    when: "Use when reading the staff member's own dashboard keyboard shortcuts (g + key).",
    tags: ["Admin - Auth Management"],
    summary: "Get your dashboard keyboard shortcuts",
    description: "Destination path -> \"g <key>\". An empty string turns that destination's default shortcut off. Revision 0 means nothing is saved yet.",
    responses: { 200: jsonResponse("Keyboard shortcuts", successEnvelope(staffShortcutsPayload)), ...errorResponses },
});

app.openapi(getStaffShortcutsRoute, async (c) => {
    return ok(c, await readStaffShortcuts(c.get("db"), c.get("user").id));
});

const updateStaffShortcutsRoute = createRoute({
    method: "put",
    path: "/shortcuts",
    operationId: "dashboard.account.shortcuts.update",
    permission: { allowAnyAdmin: true },
    agent: { revision: "required", limits: { request: 16_384, response: 16_384 }, stability: "internal" },
    when: "Use when the staff member wants to change their own dashboard keyboard shortcuts; replaces the whole map.",
    tags: ["Admin - Auth Management"],
    summary: "Save your dashboard keyboard shortcuts",
    description: "Replaces the whole map. Paths match /admin plus up to three segments; values are \"g\" then one letter or number, or \"\" to turn a default off, each used once. A stale expectedRevision is a 409.",
    request: {
        body: jsonBody(z.object({
            expectedRevision: z.number().int().min(0),
            shortcuts: z.record(z.string().max(STAFF_SHORTCUT_PATH_MAX_LENGTH), z.string().max(3)),
        })),
    },
    responses: { 200: jsonResponse("Keyboard shortcuts saved", successEnvelope(staffShortcutsPayload)), ...errorResponses, 409: conflictResponse },
});

app.openapi(updateStaffShortcutsRoute, async (c) => {
    const { expectedRevision, shortcuts } = c.req.valid("json");
    return ok(c, await writeStaffShortcuts(c.get("db"), c.get("user").id, shortcuts, expectedRevision));
});

// ── Dashboard language (per staff member; follows them to every browser) ──

const staffLanguagePayload = z.object({ language: z.enum(STAFF_LANGUAGES).nullable() });

const getStaffLanguageRoute = createRoute({
    method: "get",
    path: "/language",
    operationId: "dashboard.account.language.get",
    permission: { allowAnyAdmin: true },
    agent: {
      exposure: "excluded",
      reason: "The dashboard language is the signed-in staff member's own interface preference; agents and apps read and write in their own language.",
      stability: "internal",
    },
    tags: ["Admin - Auth Management"],
    summary: "Get your dashboard language",
    description: "The language you chose for the dashboard, or null when you never chose one (each browser then keeps its own).",
    responses: { 200: jsonResponse("Dashboard language", successEnvelope(staffLanguagePayload)), ...errorResponses },
});

app.openapi(getStaffLanguageRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    return ok(c, { language: await readStaffLanguage(c.get("db"), c.get("user").id) });
});

const updateStaffLanguageRoute = createRoute({
    method: "put",
    path: "/language",
    operationId: "dashboard.account.language.update",
    permission: { allowAnyAdmin: true },
    agent: {
      exposure: "excluded",
      reason: "Choosing the dashboard language is the signed-in staff member's own interface preference.",
      stability: "internal",
    },
    tags: ["Admin - Auth Management"],
    summary: "Save your dashboard language",
    description: "Every browser you sign in to shows the dashboard in this language. The last choice wins; saying it twice changes nothing.",
    request: { body: jsonBody(z.object({ language: z.enum(STAFF_LANGUAGES) })) },
    responses: { 200: jsonResponse("Dashboard language saved", successEnvelope(z.object({ language: z.enum(STAFF_LANGUAGES) }))), ...errorResponses },
});

app.openapi(updateStaffLanguageRoute, async (c) => {
    const { language } = c.req.valid("json");
    c.header("Cache-Control", "private, no-store");
    return ok(c, { language: await writeStaffLanguage(c.get("db"), c.get("user").id, language) });
});

const createScannerLinkRoute = createRoute({
    method: "post",
    path: "/scanner-link",
    operationId: "dashboard.scanner_device.create_link",
    permission: { allOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.PRODUCTS_ADJUST_STOCK] },
    agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, sensitive: true, stability: "internal" },
    tags: ["Admin - Auth Management"],
    summary: "Create a one-time scanner device pairing token",
    responses: {
        201: jsonResponse("One-time scanner pairing token created", successEnvelope(z.object({
            token: z.string().regex(/^sct_[a-f0-9]{64}$/),
            expiresAt: z.string().datetime(),
        }))),
        ...errorResponses,
    },
});

app.openapi(createScannerLinkRoute, async (c) => {
    const db = c.get("db");
    const principal = c.get("user");
    const owner = await db
        .select({ name: user.name, email: user.email })
        .from(user)
        .where(eq(user.id, principal.id))
        .get();
    if (!owner) throw new NotFoundError("Administrator not found");

    const token = createOpaqueScannerToken();
    const nowMs = Date.now();
    await createScannerTokenClaim(db, {
        token,
        adminId: principal.id,
        adminName: owner.name || owner.email,
        nowMs,
    });

    c.header("Cache-Control", "private, no-store, max-age=0");
    return created(c, {
        token,
        expiresAt: new Date(nowMs + SCANNER_TOKEN_TTL_SECONDS * 1_000).toISOString(),
    });
});

// ─────────────────────────────────────────
// 2FA Management
// ─────────────────────────────────────────

const get2faInfoRoute = createRoute({
    method: "get",
    path: "/2fa/info",
    operationId: "dashboard.account.two_factor.get",
    permission: { allowAnyAdmin: true },
    agent: { limits: { response: 16_384 }, stability: "internal" },
    when: "Use when checking whether two-factor authentication is set up on the signed-in staff account.",
    tags: ["Admin - Auth Management"],
    summary: "Get 2FA info for current user",
    responses: {
        200: jsonResponse("2FA info", successEnvelope(z.object({ method: z.string().max(20), twoFactorEnabled: z.boolean(), email: z.string().max(320) }))),
        ...errorResponses,
    }
});

app.openapi(get2faInfoRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = c.get("user");

    const userData = await db
        .select({ twoFactorMethod: user.twoFactorMethod, twoFactorEnabled: user.twoFactorEnabled, email: user.email })
        .from(user)
        .where(eq(user.id, sessionUser.id))
        .get();

    if (!userData) throw new NotFoundError("User not found");

    return ok(c, {
        method: (userData.twoFactorMethod || "email").slice(0, 20),
        twoFactorEnabled: userData.twoFactorEnabled,
        email: userData.email.slice(0, 320)
    });
});

const start2faMethodChallengeRoute = createRoute({
    method: "post",
    path: "/2fa/method-challenge",
    operationId: "dashboard.account.two_factor.method_challenge",
    permission: { allowAnyAdmin: true },
    agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, sensitive: true, stability: "internal" },
    tags: ["Admin - Auth Management"],
    summary: "Start a staged two-factor method change",
    request: {
        body: jsonBody(z.object({
            method: z.enum(["totp", "email"]),
            password: z.string().min(1).max(AUTH_PASSWORD_MAX_LENGTH),
        })),
    },
    responses: {
        200: jsonResponse("Staged method challenge created", successEnvelope(z.object({
            challengeId: z.string().max(100),
            totpUri: z.string().max(4096).nullable(),
            expiresAt: z.string().datetime(),
        }))),
        ...errorResponses,
    },
});

app.openapi(start2faMethodChallengeRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = await currentTwoFactorUser(db, c.get("user"));
    const session = c.get("session");
    const { method, password } = c.req.valid("json");

    if (!session) {
        throw new UnauthorizedError("No active session found");
    }
    if (!sessionUser.twoFactorEnabled) {
        throw new ConflictError("Two-factor setup must be completed before changing its method");
    }

    const authSecret = c.env.BETTER_AUTH_SECRET?.trim();
    if (!authSecret) {
        throw new ServiceUnavailableError("Two-factor method changes are unavailable");
    }

    const auth = createAuth(c.env, { appProviders: requestAppProviders(c) });
    const proofs = await staffProofs(c.env, c.get("db"), auth, sessionUser.id);
    const passwordProof = await (async () => {
        try {
            return await proofs.verifyPassword({
                headers: c.req.raw.headers,
                body: { password },
            });
        } catch {
            throw new AppError(400, "PASSWORD_INCORRECT", "Password confirmation failed");
        }
    })();
    if (passwordProof.status !== true) {
        throw new AppError(400, "PASSWORD_INCORRECT", "Password confirmation failed");
    }

    const staged = method === "totp"
        ? await createPendingTotpMethodChallenge({
            authSecret,
            userId: sessionUser.id,
            sessionId: session.id,
            email: sessionUser.email,
        })
        : await createPendingEmailMethodChallenge({
            authSecret,
            userId: sessionUser.id,
            sessionId: session.id,
        });
    const now = new Date();
    await db.batch([
        db.delete(verification).where(
            eq(verification.identifier, staged.identifier),
        ),
        db.insert(verification).values({
            id: staged.challengeId,
            identifier: staged.identifier,
            value: staged.encryptedValue,
            expiresAt: staged.expiresAt,
            createdAt: now,
            updatedAt: now,
        }),
    ]);

    const totpUri = "totpUri" in staged && typeof staged.totpUri === "string"
        ? staged.totpUri
        : null;
    return ok(c, {
        challengeId: staged.challengeId,
        totpUri,
        expiresAt: staged.expiresAt.toISOString(),
    });
});

const update2faMethodSchema = z.union([
    z.object({
        method: z.literal("totp"),
        challengeId: z.string().regex(/^tfmc_[a-f0-9]{32}$/),
        code: z.string().regex(/^\d{6}$/),
    }),
    z.object({
        method: z.literal("email"),
        challengeId: z.string().regex(/^tfmc_[a-f0-9]{32}$/),
        code: z.string().regex(/^\d{6}$/),
    }),
    z.object({
        method: z.enum(["totp", "email"]),
        code: z.string().regex(/^\d{6}$/),
    }),
]);

/**
 * Checks a code of the signed-in person's second factor through Better Auth
 * (email code or authenticator) and returns the session it proved: Better
 * Auth may rotate the session while enrolling, so the proof names the one to
 * mark verified.
 */
/**
 * The account's two-step state as stored now, read beside the proof so a
 * method switched a moment ago is the one checked; every two-step handler
 * reads this.
 */
async function currentTwoFactorUser<T extends { id: string }>(db: Database, sessionUser: T) {
    const row = await db
        .select({
            twoFactorEnabled: user.twoFactorEnabled,
            twoFactorMethod: user.twoFactorMethod,
            mustEnrollTwoFactor: user.mustEnrollTwoFactor,
        })
        .from(user)
        .where(eq(user.id, sessionUser.id))
        .get();
    if (!row) throw new UnauthorizedError("No active session found");
    return { ...sessionUser, ...row };
}

async function verifySessionTwoFactorCode(
    c: Context<{ Bindings: Env }>,
    verificationMethod: "totp" | "email",
    code: string,
): Promise<{ sessionId: string; sessionToken: string }> {
    const db = c.get("db");
    const sessionUser = c.get("user");
    const session = c.get("session");
    if (!session) throw new UnauthorizedError("No active session found");
    const auth = createAuth(c.env, { appProviders: requestAppProviders(c) });
    const proofs = await staffProofs(c.env, c.get("db"), auth, sessionUser.id);
    const verifiedProof = await (async () => {
        try {
            const betterAuthResult = verificationMethod === "email"
                ? await proofs.verifyTwoFactorOTP({
                    headers: c.req.raw.headers,
                    body: { code, trustDevice: false },
                    returnHeaders: true,
                }) as BetterAuthHeadersResult<{ token?: string }>
                : await proofs.verifyTOTP({
                    headers: c.req.raw.headers,
                    body: { code, trustDevice: false },
                    returnHeaders: true,
                }) as BetterAuthHeadersResult<{ token?: string }>;
            appendBetterAuthSetCookies(c, betterAuthResult.headers);
            const cookieSessionToken = getSessionTokenFromSetCookie(
                betterAuthResult.headers,
                auth,
            );
            return {
                token: cookieSessionToken ?? betterAuthResult.response?.token,
                allowRotatedCookieSession: Boolean(cookieSessionToken),
            };
        } catch (error) {
            throw twoFactorCodeRejected(error);
        }
    })();

    if (!verifiedProof.token) {
        throw new UnauthorizedError("Two-factor verification did not return a session proof");
    }
    const verifiedSession = await db
        .select({ id: sessionTable.id, token: sessionTable.token })
        .from(sessionTable)
        .where(
            verifiedProof.allowRotatedCookieSession
                ? and(
                    eq(sessionTable.token, verifiedProof.token),
                    eq(sessionTable.userId, sessionUser.id),
                )
                : and(
                    eq(sessionTable.id, session.id),
                    eq(sessionTable.token, verifiedProof.token),
                    eq(sessionTable.userId, sessionUser.id),
                ),
        )
        .get();
    if (!verifiedSession) {
        throw new UnauthorizedError("Two-factor method proof is invalid");
    }
    return {
        sessionId: verifiedSession.id,
        sessionToken: verifiedSession.token,
    };
}

const update2faMethodRoute = createRoute({
    method: "post",
    path: "/2fa/method",
    operationId: "dashboard.account.two_factor.method_update",
    permission: { allowAnyAdmin: true },
    agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, sensitive: true, stability: "internal" },
    tags: ["Admin - Auth Management"],
    summary: "Update 2FA method",
    request: { body: jsonBody(update2faMethodSchema) },
    responses: {
        200: jsonResponse("Method updated", successEnvelope(z.object({
            backupCodes: z.array(z.string().max(100)).max(20).optional(),
        }))),
        ...errorResponses,
    }
});

app.openapi(update2faMethodRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = await currentTwoFactorUser(db, c.get("user"));
    const session = c.get("session");
    const methodInput = c.req.valid("json");
    const { method } = methodInput;

    if (!session) {
        throw new UnauthorizedError("No active session found");
    }

    const verifySubmittedCode = (verificationMethod: "totp" | "email", code: string) =>
        verifySessionTwoFactorCode(c, verificationMethod, code);

    if ("challengeId" in methodInput) {
        if (!sessionUser.twoFactorEnabled) {
            throw new ConflictError("Two-factor setup must be completed before changing its method");
        }

        const authSecret = c.env.BETTER_AUTH_SECRET?.trim();
        if (!authSecret) {
            throw new ServiceUnavailableError("Two-factor method changes are unavailable");
        }

        const now = new Date();
        const identifier = getTwoFactorMethodChallengeIdentifier(
            sessionUser.id,
            session.id,
        );
        // Column-typed comparisons: a raw Date inside sql`` cannot be bound by D1.
        const liveChallenge = and(
            eq(verification.id, methodInput.challengeId),
            eq(verification.identifier, identifier),
            gt(verification.expiresAt, now),
        );
        const challengeRow = await db
            .select({ value: verification.value })
            .from(verification)
            .where(liveChallenge)
            .get();
        if (!challengeRow) throw twoFactorSetupExpired();

        const pending = await readPendingTwoFactorMethodChallenge({
            authSecret,
            encryptedValue: challengeRow.value,
            userId: sessionUser.id,
            sessionId: session.id,
            expectedMethod: method,
            now,
        });
        if (!pending) throw twoFactorSetupExpired();

        const existingTwoFactorRows = await db
            .select({ id: twoFactorTable.id })
            .from(twoFactorTable)
            .where(eq(twoFactorTable.userId, sessionUser.id))
            .limit(2);
        if (existingTwoFactorRows.length !== 1) {
            throw new ConflictError("The existing two-factor authority is unavailable");
        }
        const existingTwoFactor = existingTwoFactorRows[0]!;

        if (pending.method === "email") {
            const proofSession = await verifySubmittedCode("email", methodInput.code);

            const claimedAt = new Date();
            const emailGuard = buildBatchGuard(db, sql`EXISTS (
                SELECT 1 FROM ${verification} WHERE ${liveChallenge}
            ) AND EXISTS (
                SELECT 1 FROM ${user}
                WHERE ${user.id} = ${sessionUser.id}
                  AND ${user.twoFactorEnabled} = ${true}
            ) AND EXISTS (
                SELECT 1 FROM ${sessionTable}
                WHERE ${sessionTable.id} = ${proofSession.sessionId}
                  AND ${sessionTable.userId} = ${sessionUser.id}
                  AND ${sessionTable.token} = ${proofSession.sessionToken}
            ) AND EXISTS (
                SELECT 1 FROM ${twoFactorTable}
                WHERE ${twoFactorTable.id} = ${existingTwoFactor.id}
                  AND ${twoFactorTable.userId} = ${sessionUser.id}
            )`, "TWO_FACTOR_METHOD_CHALLENGE_CONFLICT");
            try {
                await safeBatch(db, [
                    emailGuard,
                    // Email codes replace the authenticator: its key stops
                    // signing in (recovery codes keep working).
                    db.update(twoFactorTable)
                        .set({ verified: false, updatedAt: claimedAt })
                        .where(and(
                            eq(twoFactorTable.id, existingTwoFactor.id),
                            eq(twoFactorTable.userId, sessionUser.id),
                        )),
                    db.update(user)
                        .set({
                            twoFactorEnabled: true,
                            twoFactorMethod: "email",
                            mustEnrollTwoFactor: false,
                            updatedAt: claimedAt,
                        })
                        .where(eq(user.id, sessionUser.id)),
                    db.update(sessionTable)
                        .set({ twoFactorVerified: true, updatedAt: claimedAt })
                        .where(and(
                            eq(sessionTable.id, proofSession.sessionId),
                            eq(sessionTable.userId, sessionUser.id),
                            eq(sessionTable.token, proofSession.sessionToken),
                        )),
                    // A new second factor signs out every other session: each
                    // must sign in again with the method in use now.
                    db.delete(sessionTable).where(and(
                        eq(sessionTable.userId, sessionUser.id),
                        ne(sessionTable.id, proofSession.sessionId),
                    )),
                    db.delete(verification).where(and(
                        eq(verification.id, methodInput.challengeId),
                        eq(verification.identifier, identifier),
                    )),
                ]);
            } catch (error) {
                if (isBatchGuardError(error, "TWO_FACTOR_METHOD_CHALLENGE_CONFLICT")) {
                    throw new ConflictError("The email method change was already used or became stale");
                }
                throw error;
            }

            return ok(c, {});
        }

        // The new key's code is a proof like any other: it spends the person's budget.
        const proofs = await staffProofs(c.env, db, createAuth(c.env, { appProviders: requestAppProviders(c) }), sessionUser.id);
        if (!(await proofs.verifyPendingTotpCode(pending.secret, methodInput.code))) {
            throw twoFactorCodeRejected();
        }

        const authorityGuard = buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${verification} WHERE ${liveChallenge}
        ) AND EXISTS (
            SELECT 1 FROM ${user}
            WHERE ${user.id} = ${sessionUser.id}
              AND ${user.twoFactorEnabled} = ${true}
        ) AND EXISTS (
            SELECT 1 FROM ${sessionTable}
            WHERE ${sessionTable.id} = ${session.id}
              AND ${sessionTable.userId} = ${sessionUser.id}
        ) AND EXISTS (
            SELECT 1 FROM ${twoFactorTable}
            WHERE ${twoFactorTable.id} = ${existingTwoFactor.id}
              AND ${twoFactorTable.userId} = ${sessionUser.id}
        )`, "TWO_FACTOR_METHOD_CHALLENGE_CONFLICT");
        const claimedAt = new Date();
        try {
            await safeBatch(db, [
                authorityGuard,
                db.update(twoFactorTable)
                    .set({
                        secret: pending.encryptedSecret,
                        backupCodes: pending.storedBackupCodes,
                        verified: true,
                        updatedAt: claimedAt,
                    })
                    .where(and(
                        eq(twoFactorTable.id, existingTwoFactor.id),
                        eq(twoFactorTable.userId, sessionUser.id),
                    )),
                db.update(user)
                    .set({
                        twoFactorEnabled: true,
                        twoFactorMethod: "totp",
                        mustEnrollTwoFactor: false,
                        updatedAt: claimedAt,
                    })
                    .where(eq(user.id, sessionUser.id)),
                db.update(sessionTable)
                    .set({ twoFactorVerified: true, updatedAt: claimedAt })
                    .where(and(
                        eq(sessionTable.id, session.id),
                        eq(sessionTable.userId, sessionUser.id),
                    )),
                db.delete(sessionTable).where(and(
                    eq(sessionTable.userId, sessionUser.id),
                    ne(sessionTable.id, session.id),
                )),
                db.delete(verification).where(and(
                    eq(verification.id, methodInput.challengeId),
                    eq(verification.identifier, identifier),
                )),
            ]);
        } catch (error) {
            if (isBatchGuardError(error, "TWO_FACTOR_METHOD_CHALLENGE_CONFLICT")) {
                throw new ConflictError("The authenticator setup changed before it could be committed");
            }
            throw error;
        }

        return ok(c, { backupCodes: pending.backupCodes });
    }

    const currentMethod = sessionUser.twoFactorMethod === "totp" ||
        sessionUser.twoFactorMethod === "email"
        ? sessionUser.twoFactorMethod
        : null;
    const hasEstablishedMethod = sessionUser.twoFactorEnabled === true &&
        sessionUser.mustEnrollTwoFactor !== true &&
        currentMethod !== null;
    if (hasEstablishedMethod && currentMethod !== method) {
        throw new ConflictError(
            "Changing an established two-factor method requires a password-bound challenge",
        );
    }

    const proofSession = await verifySubmittedCode(method, methodInput.code);
    const twoFactorRows = await db
        .select({ id: twoFactorTable.id })
        .from(twoFactorTable)
        .where(eq(twoFactorTable.userId, sessionUser.id))
        .limit(2);
    if (twoFactorRows.length !== 1) {
        throw new ConflictError("Two-factor setup authority is unavailable");
    }

    const authority = twoFactorRows[0]!;
    const committedAt = new Date();
    const enrollmentGuard = buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${sessionTable}
        WHERE ${sessionTable.id} = ${proofSession.sessionId}
          AND ${sessionTable.userId} = ${sessionUser.id}
          AND ${sessionTable.token} = ${proofSession.sessionToken}
    ) AND EXISTS (
        SELECT 1 FROM ${twoFactorTable}
        WHERE ${twoFactorTable.id} = ${authority.id}
          AND ${twoFactorTable.userId} = ${sessionUser.id}
    ) AND EXISTS (
        SELECT 1 FROM ${user}
        WHERE ${user.id} = ${sessionUser.id}
          AND ${user.twoFactorEnabled} = ${true}
    )`, "TWO_FACTOR_ENROLLMENT_CONFLICT");
    try {
        await safeBatch(db, [
            enrollmentGuard,
            // The authenticator key counts only when it is the method: someone
            // who chose email codes never scanned it, so sign-in must not
            // offer an authenticator they don't have.
            db.update(twoFactorTable)
                .set({ verified: method === "totp", updatedAt: committedAt })
                .where(and(
                    eq(twoFactorTable.id, authority.id),
                    eq(twoFactorTable.userId, sessionUser.id),
                )),
            db.update(user)
                .set({
                    twoFactorEnabled: true,
                    twoFactorMethod: method,
                    mustEnrollTwoFactor: false,
                    updatedAt: committedAt,
                })
                .where(eq(user.id, sessionUser.id)),
            db.update(sessionTable)
                .set({ twoFactorVerified: true, updatedAt: committedAt })
                .where(and(
                    eq(sessionTable.id, proofSession.sessionId),
                    eq(sessionTable.userId, sessionUser.id),
                    eq(sessionTable.token, proofSession.sessionToken),
                )),
            // Turning two-step on signs out every other session: one taken
            // before it was on must sign in again with both factors, never
            // sit at the code prompt guessing.
            ...(hasEstablishedMethod
                ? []
                : [db.delete(sessionTable).where(and(
                    eq(sessionTable.userId, sessionUser.id),
                    ne(sessionTable.id, proofSession.sessionId),
                ))]),
        ]);
    } catch (error) {
        if (isBatchGuardError(error, "TWO_FACTOR_ENROLLMENT_CONFLICT")) {
            throw new ConflictError("Two-factor enrollment changed before it could be committed");
        }
        throw error;
    }

    return ok(c, {});
});

/**
 * Whether the store requires two-step verification for this person. Staff the
 * store invited enrol at their first sign-in and may never turn it off (the
 * README's "required for invited admins"); the first admin and manually
 * created admins may. A revoked invitation does not count.
 */
function twoFactorRequiredFor(db: Database, userId: string) {
    return db
        .select({ id: adminInvitations.id })
        .from(adminInvitations)
        .where(and(eq(adminInvitations.userId, userId), ne(adminInvitations.status, "revoked")))
        .get()
        .then(Boolean);
}

const twoFactorRequired = () => new AppError(
    403,
    "TWO_FACTOR_REQUIRED",
    "This store requires two-step verification for invited staff, so it can't be turned off.",
);

const disable2faRoute = createRoute({
    method: "post",
    path: "/2fa/disable",
    operationId: "dashboard.account.two_factor.disable",
    permission: { allowAnyAdmin: true },
    agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, sensitive: true, stability: "internal" },
    tags: ["Admin - Auth Management"],
    summary: "Turn off two-step verification",
    description: "Needs the password and a current code of the account's method (an emailed code is sent with Better Auth's send-otp first). Removes the authenticator key and recovery codes. Refused with 403 TWO_FACTOR_REQUIRED for staff the store invited, who must keep it on.",
    request: {
        body: jsonBody(z.object({
            password: z.string().min(1).max(AUTH_PASSWORD_MAX_LENGTH),
            code: z.string().regex(/^\d{6}$/),
        })),
    },
    responses: { 200: jsonResponse("Two-step verification turned off", messageResponse), ...errorResponses },
});

app.openapi(disable2faRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = await currentTwoFactorUser(db, c.get("user"));
    const session = c.get("session");
    const { password, code } = c.req.valid("json");

    if (!session) throw new UnauthorizedError("No active session found");
    if (!sessionUser.twoFactorEnabled) throw new ConflictError("Two-step verification is already off");
    if (await twoFactorRequiredFor(db, sessionUser.id)) throw twoFactorRequired();

    const auth = createAuth(c.env, { appProviders: requestAppProviders(c) });
    const proofs = await staffProofs(c.env, c.get("db"), auth, sessionUser.id);
    const passwordProof = await proofs.verifyPassword({
        headers: c.req.raw.headers,
        body: { password },
    }).catch(() => null);
    if (passwordProof?.status !== true) {
        throw new AppError(400, "PASSWORD_INCORRECT", "Password confirmation failed");
    }
    await verifySessionTwoFactorCode(c, sessionUser.twoFactorMethod === "totp" ? "totp" : "email", code);

    const changedAt = new Date();
    const stillAllowed = buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${user}
        WHERE ${user.id} = ${sessionUser.id}
          AND ${user.twoFactorEnabled} = ${true}
    ) AND NOT EXISTS (
        SELECT 1 FROM ${adminInvitations}
        WHERE ${adminInvitations.userId} = ${sessionUser.id}
          AND ${adminInvitations.status} <> 'revoked'
    )`, "TWO_FACTOR_DISABLE_CONFLICT");
    try {
        await safeBatch(db, [
            stillAllowed,
            db.delete(twoFactorTable).where(eq(twoFactorTable.userId, sessionUser.id)),
            db.update(user)
                .set({ twoFactorEnabled: false, twoFactorMethod: null, updatedAt: changedAt })
                .where(eq(user.id, sessionUser.id)),
            db.delete(verification).where(
                eq(verification.identifier, getTwoFactorMethodChallengeIdentifier(sessionUser.id, session.id)),
            ),
        ]);
    } catch (error) {
        if (isBatchGuardError(error, "TWO_FACTOR_DISABLE_CONFLICT")) {
            throw new ConflictError("Two-step verification changed before it could be turned off");
        }
        throw error;
    }

    const notice = sendStaffTwoStepOffEmail({
        db,
        env: c.env as unknown as Record<string, unknown>,
        dashboardUrl: c.env.BETTER_AUTH_URL,
        user: { name: sessionUser.name, email: sessionUser.email },
        appProviders: requestAppProviders(c),
    });
    try {
        c.executionCtx.waitUntil(notice);
    } catch {
        await notice;
    }

    return ok(c, { message: "Two-step verification turned off" });
});

const verify2faRoute = createRoute({
    method: "post",
    path: "/2fa/verify",
    operationId: "dashboard.account.two_factor.verify",
    permission: { allowAnyAdmin: true },
    agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, stability: "internal" },
    tags: ["Admin - Auth Management"],
    summary: "Verify 2FA code",
    request: {
        body: jsonBody(z.object({
            code: z.string(),
            trustDevice: z.boolean().optional(),
            type: z.enum(["totp", "email", "backup"]).optional().default("totp")
        }))
    },
    responses: { 200: jsonResponse("2FA verified", messageResponse), ...errorResponses }
});

app.openapi(verify2faRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = c.get("user");
    const session = c.get("session");
    const { code, trustDevice, type } = c.req.valid("json");

    if (!session) {
        throw new UnauthorizedError("No active session found");
    }

    if (trustDevice === true) {
        throw new ValidationError("Trusted-device 2FA verification is not enabled");
    }
    // An authenticator code counts only while the authenticator is the account's method.
    if (type === "totp" && !authenticatorAllowed((await currentTwoFactorUser(db, sessionUser)).twoFactorMethod)) {
        throw new ValidationError("This account signs in with emailed codes, not an authenticator app");
    }

    const proofs = await staffProofs(c.env, c.get("db"), createAuth(c.env, { appProviders: requestAppProviders(c) }), sessionUser.id);
    const verifyResult = await (async () => {
        try {
            if (type === "backup") {
                return await proofs.verifyBackupCode({ headers: c.req.raw.headers, body: { code } });
            }
            if (type === "email") {
                return await proofs.verifyTwoFactorOTP({ headers: c.req.raw.headers, body: { code, trustDevice: trustDevice ?? false } });
            }
            return await proofs.verifyTOTP({ headers: c.req.raw.headers, body: { code, trustDevice: trustDevice ?? false } });
        } catch {
            throw new ValidationError("The verification code is invalid or expired");
        }
    })() as { token?: string; user?: { id: string } } | null;

    const sessionToken = verifyResult?.token;
    if (!sessionToken) {
        throw new UnauthorizedError("Two-factor verification did not return a session proof");
    }

    const sessionByToken = await db
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(and(
            eq(sessionTable.id, session.id),
            eq(sessionTable.userId, sessionUser.id),
            eq(sessionTable.token, sessionToken),
        ))
        .get();
    if (!sessionByToken) {
        throw new UnauthorizedError("Two-factor verification proof is invalid");
    }

    await db.update(sessionTable).set({ twoFactorVerified: true }).where(eq(sessionTable.id, sessionByToken.id));
    return ok(c, { message: "Two-factor authentication verified" });
});

// ─────────────────────────────────────────
// Account Security
// ─────────────────────────────────────────

const accountSessionSchema = z.object({
    commandId: z.string().regex(/^acs_[A-Za-z0-9_-]{43}$/),
    current: z.boolean(),
    deviceLabel: z.string().max(100),
    deviceType: z.enum(["desktop", "mobile", "tablet", "unknown"]),
    networkHint: z.string().max(100).nullable(),
    localNetwork: z.boolean(),
    twoFactorVerified: z.boolean(),
    impersonated: z.boolean(),
    createdAt: z.string().datetime(),
    lastActiveAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
});

const accountSessionProjection = {
    id: sessionTable.id,
    ipAddress: sessionTable.ipAddress,
    userAgent: sessionTable.userAgent,
    impersonatedBy: sessionTable.impersonatedBy,
    twoFactorVerified: sessionTable.twoFactorVerified,
    createdAt: sessionTable.createdAt,
    updatedAt: sessionTable.updatedAt,
    expiresAt: sessionTable.expiresAt,
};

const MAX_VISIBLE_ACCOUNT_SESSIONS = 25;

function getAccountSessionCommandSecret(env: Env | undefined): string {
    const secret = env?.BETTER_AUTH_SECRET?.trim();
    if (!secret) {
        throw new ServiceUnavailableError("Account session management is unavailable");
    }
    return secret;
}

async function loadActiveCurrentAccountSession(
    db: Database,
    userId: string,
    currentSessionId: string,
    now: Date,
) {
    return db
        .select(accountSessionProjection)
        .from(sessionTable)
        .where(and(
            eq(sessionTable.id, currentSessionId),
            eq(sessionTable.userId, userId),
            gt(sessionTable.expiresAt, now),
        ))
        .get();
}

async function loadVisibleOtherAccountSessions(
    db: Database,
    userId: string,
    currentSessionId: string,
    now: Date,
) {
    return db
        .select(accountSessionProjection)
        .from(sessionTable)
        .where(and(
            eq(sessionTable.userId, userId),
            ne(sessionTable.id, currentSessionId),
            gt(sessionTable.expiresAt, now),
        ))
        .orderBy(desc(sessionTable.updatedAt))
        .limit(MAX_VISIBLE_ACCOUNT_SESSIONS);
}

async function loadVisibleAgentOwnedAccountSessions(
    db: Database,
    userId: string,
    now: Date,
) {
    return db
        .select(accountSessionProjection)
        .from(sessionTable)
        .where(and(
            eq(sessionTable.userId, userId),
            gt(sessionTable.expiresAt, now),
        ))
        .orderBy(desc(sessionTable.updatedAt))
        .limit(MAX_VISIBLE_ACCOUNT_SESSIONS + 1);
}

function activeCurrentAccountSessionGuard(
    userId: string,
    currentSessionId: string,
) {
    return sql`EXISTS (
        SELECT 1
        FROM "session" AS "current_account_session"
        WHERE "current_account_session"."id" = ${currentSessionId}
          AND "current_account_session"."user_id" = ${userId}
          AND "current_account_session"."expires_at" > unixepoch()
    )`;
}

const listAccountSessionsRoute = createRoute({
    method: "get",
    path: "/sessions",
    operationId: "dashboard.account.sessions.list",
    permission: { allowAnyAdmin: true },
    agent: { stability: "internal" },
    when: "Use when the staff member asks which devices or browsers are signed in to their own account.",
    tags: ["Admin - Auth Management"],
    summary: "List active sessions for the current user",
    responses: {
        200: jsonResponse("Current user session list", successEnvelope(z.object({
            sessions: z.array(accountSessionSchema).max(MAX_VISIBLE_ACCOUNT_SESSIONS),
            hasMore: z.boolean(),
        }))),
        ...errorResponses,
        503: serviceUnavailableResponse,
    },
});

app.openapi(listAccountSessionsRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = c.get("user");
    const currentSession = c.get("session");
    const isAgentPrincipal = Boolean(c.get("agentPrincipal"));

    if (!currentSession && !isAgentPrincipal) {
        throw new UnauthorizedError("No active session found");
    }

    const createCommandId = await createAccountSessionCommandIdFactory(
        getAccountSessionCommandSecret(c.env),
    );

    if (!currentSession) {
        const rows = await loadVisibleAgentOwnedAccountSessions(
            db,
            sessionUser.id,
            new Date(),
        );
        const visibleRows = rows.slice(0, MAX_VISIBLE_ACCOUNT_SESSIONS);
        return ok(c, {
            sessions: await Promise.all(visibleRows.map(async (row) =>
                presentAccountSession(row, "", await createCommandId(row.id))
            )),
            hasMore: rows.length > visibleRows.length,
        });
    }

    const now = new Date();
    const current = await loadActiveCurrentAccountSession(
        db,
        sessionUser.id,
        currentSession.id,
        now,
    );

    if (!current) {
        throw new UnauthorizedError("The current session is no longer active");
    }

    const otherSessions = await loadVisibleOtherAccountSessions(
        db,
        sessionUser.id,
        currentSession.id,
        now,
    );
    const visibleOtherSessions = otherSessions.slice(
        0,
        MAX_VISIBLE_ACCOUNT_SESSIONS - 1,
    );
    const visibleSessions = [current, ...visibleOtherSessions];
    const presentedSessions = await Promise.all(
        visibleSessions.map(async (row) =>
            presentAccountSession(
                row,
                currentSession.id,
                await createCommandId(row.id),
            )
        ),
    );

    return ok(c, {
        sessions: presentedSessions,
        hasMore: otherSessions.length > visibleOtherSessions.length,
    });
});

const revokeAccountSessionRoute = createRoute({
    method: "delete",
    path: "/sessions/{commandId}",
    operationId: "dashboard.account.sessions.revoke",
    permission: { allowAnyAdmin: true },
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when the staff member wants one other device or browser session of their own account signed out.",
    tags: ["Admin - Auth Management"],
    summary: "Revoke another session for the current user",
    request: {
        params: z.object({
            commandId: z.string().regex(/^acs_[A-Za-z0-9_-]{43}$/),
        }),
    },
    responses: { 200: jsonResponse("Session revoked", messageResponse), ...errorResponses, 503: serviceUnavailableResponse },
});

app.openapi(revokeAccountSessionRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = c.get("user");
    const currentSession = c.get("session");
    const { commandId } = c.req.valid("param");
    const isAgentPrincipal = Boolean(c.get("agentPrincipal"));

    if (!currentSession && !isAgentPrincipal) {
        throw new UnauthorizedError("No active session found");
    }

    const createCommandId = await createAccountSessionCommandIdFactory(
        getAccountSessionCommandSecret(c.env),
    );
    const now = new Date();
    const candidates = currentSession
        ? await (async () => {
            const current = await loadActiveCurrentAccountSession(
                db,
                sessionUser.id,
                currentSession.id,
                now,
            );
            if (!current) {
                throw new UnauthorizedError("The current session is no longer active");
            }
            if (commandId === await createCommandId(current.id)) {
                throw new ValidationError(
                    "The current session cannot be revoked here. Use Sign out instead.",
                );
            }
            const rows = await loadVisibleOtherAccountSessions(
                db,
                sessionUser.id,
                currentSession.id,
                now,
            );
            return rows.slice(0, MAX_VISIBLE_ACCOUNT_SESSIONS - 1);
        })()
        : (await loadVisibleAgentOwnedAccountSessions(
            db,
            sessionUser.id,
            now,
        )).slice(0, MAX_VISIBLE_ACCOUNT_SESSIONS);
    const candidateCommandIds = await Promise.all(
        candidates.map((candidate) => createCommandId(candidate.id)),
    );
    const targetIndex = candidateCommandIds.indexOf(commandId);
    const targetSessionId = candidates[targetIndex]?.id;
    if (targetIndex < 0 || !targetSessionId) {
        throw new NotFoundError("Session not found");
    }

    const revokeWhere = currentSession
        ? and(
            eq(sessionTable.id, targetSessionId),
            eq(sessionTable.userId, sessionUser.id),
            ne(sessionTable.id, currentSession.id),
            activeCurrentAccountSessionGuard(sessionUser.id, currentSession.id),
        )
        : and(
            eq(sessionTable.id, targetSessionId),
            eq(sessionTable.userId, sessionUser.id),
        );
    const revoked = await db
        .delete(sessionTable)
        .where(revokeWhere)
        .returning({ id: sessionTable.id });

    if (revoked.length === 0) {
        throw new NotFoundError("Session not found");
    }

    return ok(c, { message: "Session signed out successfully" });
});

const revokeOtherAccountSessionsRoute = createRoute({
    method: "delete",
    path: "/sessions",
    operationId: "dashboard.account.sessions.revoke_others",
    permission: { allowAnyAdmin: true },
    agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, stability: "internal" },
    when: "Use when the staff member wants every browser session of their own account signed out (for example after losing a phone).",
    tags: ["Admin - Auth Management"],
    summary: "Sign out browser sessions",
    description:
        "A dashboard browser keeps its current session and signs out every other device. An agent credential has no browser session to preserve, so CLI and MCP calls sign out every browser session for the owner.",
    responses: {
        200: jsonResponse("Other sessions revoked", successEnvelope(z.object({
            message: z.string(),
            revokedCount: z.number().int().nonnegative(),
        }))),
        ...errorResponses,
        503: serviceUnavailableResponse,
    },
});

app.openapi(revokeOtherAccountSessionsRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = c.get("user");
    const currentSession = c.get("session");
    const isAgentPrincipal = Boolean(c.get("agentPrincipal"));

    if (!currentSession && !isAgentPrincipal) {
        throw new UnauthorizedError("No active session found");
    }
    if (!currentSession) {
        const revoked = await db
            .delete(sessionTable)
            .where(eq(sessionTable.userId, sessionUser.id))
            .returning({ id: sessionTable.id });
        return ok(c, {
            message: revoked.length === 0
                ? "No active browser sessions were found"
                : "Browser sessions signed out successfully",
            revokedCount: revoked.length,
        });
    }
    const current = await loadActiveCurrentAccountSession(
        db,
        sessionUser.id,
        currentSession.id,
        new Date(),
    );
    if (!current) {
        throw new UnauthorizedError("The current session is no longer active");
    }

    const revoked = await db
        .delete(sessionTable)
        .where(and(
            eq(sessionTable.userId, sessionUser.id),
            ne(sessionTable.id, currentSession.id),
            activeCurrentAccountSessionGuard(sessionUser.id, currentSession.id),
        ))
        .returning({ id: sessionTable.id });

    return ok(c, {
        message: revoked.length === 0
            ? "No other active sessions were found"
            : "Other sessions signed out successfully",
        revokedCount: revoked.length,
    });
});

const getAccountSecurityRoute = createRoute({
    method: "get",
    path: "/account-security",
    operationId: "dashboard.account.security_get",
    permission: { allowAnyAdmin: true },
    agent: { limits: { response: 16_384 }, stability: "internal" },
    when: "Use when checking the signed-in staff member's own account security: 2FA status, password age, sign-in methods.",
    tags: ["Admin - Auth Management"],
    summary: "Get current user account security data",
    responses: {
        200: jsonResponse("Account security data", successEnvelope(z.object({
            twoFactorMethod: z.string().nullable(),
            isSuperAdmin: z.boolean(),
            /** The store requires two-step verification for this person (invited staff): it can't be turned off. */
            twoFactorRequired: z.boolean(),
        }))),
        ...errorResponses,
    }
});

app.openapi(getAccountSecurityRoute, async (c) => {
    const db = c.get("db");
    const sessionUser = c.get("user");
    const [dbUser, required] = await Promise.all([
        db
            .select({
                twoFactorMethod: user.twoFactorMethod,
                isSuperAdmin: user.isSuperAdmin,
            })
            .from(user)
            .where(eq(user.id, sessionUser.id))
            .get(),
        twoFactorRequiredFor(db, sessionUser.id),
    ]);

    return ok(c, {
        twoFactorMethod: dbUser?.twoFactorMethod || null,
        isSuperAdmin: dbUser?.isSuperAdmin ?? false,
        twoFactorRequired: required,
    });
});

// ─────────────────────────────────────────
// Setup Endpoint (bypasses normal auth)
// ─────────────────────────────────────────

const setupApp = new OpenAPIHono<{ Bindings: Env }>();

async function firstAdminExists(db: Database): Promise<boolean> {
    return adminPrincipalExists(db);
}

// ── Admin Exists Check (for setup page) ──

function isSetupTokenRequired(env: Env): boolean {
    return env.PLATFORM_CONFIG?.setupTokenRequired === true;
}

async function sha256Digest(value: string): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** Constant-time comparison over fixed-length digests so token length never leaks. */
async function setupTokenMatches(provided: string, expected: string): Promise<boolean> {
    const [a, b] = await Promise.all([sha256Digest(provided), sha256Digest(expected)]);
    let mismatch = 0;
    for (let index = 0; index < a.length; index += 1) mismatch |= (a[index] ?? 0) ^ (b[index] ?? 0);
    return mismatch === 0;
}

/**
 * Gated first-admin setup (issue #358). When the Platform setting requires a
 * token, the request must carry the HKDF-derived `ADMIN_SETUP_TOKEN`; the
 * value is compared after the setup rate limit so guesses are bounded, and it
 * is never logged or echoed.
 */
async function enforceSetupToken(c: Context<{ Bindings: Env }>): Promise<void> {
    const env = c.env;
    if (!isSetupTokenRequired(env)) return;
    const expected = env.ADMIN_SETUP_TOKEN;
    if (typeof expected !== "string" || expected.length === 0) {
        throw new ServiceUnavailableError("First-admin setup requires a setup token, but the runtime secret is unavailable.");
    }
    const provided = c.req.header(ADMIN_SETUP_TOKEN_HEADER)?.trim() ?? "";
    if (!provided || !(await setupTokenMatches(provided, expected))) {
        console.warn(`[SECURITY] Setup token rejected. Network: ${getClientNetworkForLog(c)}`);
        throw new ForbiddenError("A valid setup token is required to complete first-admin setup.");
    }
}

const adminExistsRoute = createRoute({
    agent: {
      exposure: "excluded",
      principals: ["internal"],
      limits: { request: 16_384, response: 16_384 },
      reason: "Unauthenticated first-deployment readiness probe; setup is complete before an agent grant can exist.",
    },
    method: "get",
    path: "/",
    tags: ["Admin - Setup"],
    summary: "Check if any admin user exists",
    responses: {
        200: jsonResponse("Admin exists status", successEnvelope(z.object({
            adminExists: z.boolean(),
            /** True when POST requires the derived setup token header. */
            setupTokenRequired: z.boolean(),
        }))),
    }
});

setupApp.openapi(adminExistsRoute, async (c) => {
    const db = c.get("db");
    const adminExists = await firstAdminExists(db);
    return ok(c, { adminExists, setupTokenRequired: isSetupTokenRequired(c.env) });
});

const setupSchema = z.object({
    name: z.string().min(1).max(100),
    email: z.string().email(),
    password: z.string()
        .min(AUTH_PASSWORD_MIN_LENGTH, `Password must be at least ${AUTH_PASSWORD_MIN_LENGTH} characters`)
        .max(AUTH_PASSWORD_MAX_LENGTH, `Password must be at most ${AUTH_PASSWORD_MAX_LENGTH} characters`),
    /**
     * Optional headless store setup (scripts, automated installs): applied
     * right after the first admin exists, exactly like the dashboard's
     * "Tell us about your store" step. Without it the dashboard asks.
     */
    store: z.object({
        storeName: z.string().trim().min(1).max(STORE_NAME_MAX_LENGTH),
        countryCode: z.string().trim().length(2),
        currencyCode: z.string().trim().length(3).optional(),
        locale: z.string().trim().length(2).optional(),
        timeZone: z.string().trim().min(1).max(TIME_ZONE_MAX_LENGTH)
            .refine(isValidTimeZone, "Use an IANA time zone, such as Europe/London."),
        unitSystem: z.enum(UNIT_SYSTEMS).optional(),
        weightUnit: z.enum(WEIGHT_UNITS).optional(),
    }).optional(),
});

/**
 * The optional store setup of a first-admin request, after the admin exists.
 * The admin is never undone for it: a refusal (not a new store, a bad
 * country) is reported as skipped and the dashboard step stays available.
 */
async function applySetupStore(
    c: Context<{ Bindings: Env }>,
    store: z.infer<typeof setupSchema>["store"],
): Promise<"applied" | "skipped" | "not_requested"> {
    if (!store) return "not_requested";
    try {
        const result = await applyStoreSetup(c.get("db"), store, settingsMirror(c.env));
        if (result.priceIncrementChanged) {
            await rebuildCatalogProjectionsAfterWrite(c, c.get("db"), "setup");
        }
        return "applied";
    } catch (error: unknown) {
        console.warn("[setup] store setup skipped:", error instanceof Error ? error.message.slice(0, 200) : "unknown");
        return "skipped";
    }
}

async function verifyExistingSetupAccountPassword(
    auth: ReturnType<typeof createAuth>,
    db: Pick<Database, "delete">,
    email: string,
    password: string,
): Promise<boolean> {
    try {
        const result = await auth.api.signInEmail({ body: { email, password } });
        const token = (result as { token?: string } | undefined)?.token;
        if (!token) return false;
        await db.delete(sessionTable).where(eq(sessionTable.token, token));
        return true;
    } catch {
        return false;
    }
}

const setupRoute = createRoute({
    agent: {
      exposure: "excluded",
      principals: ["internal"],
      risk: "security",
      limits: { request: 16_384, response: 16_384 },
      reason: "Unauthenticated first-admin credential bootstrap belongs to the setup ceremony and must not accept agent input.",
    },
    method: "post",
    path: "/",
    tags: ["Admin - Setup"],
    summary: "Initial admin setup (first user only)",
    request: { body: jsonBody(setupSchema) },
    responses: {
        201: jsonResponse("Admin account created", successEnvelope(z.object({
            message: z.string(),
            userId: z.string(),
            /** Whether the optional `store` setup was applied. */
            storeSetup: z.enum(["applied", "skipped", "not_requested"]),
        }))),
        ...errorResponses,
    }
});

setupApp.openapi(setupRoute, async (c) => {
    const db = c.get("db");
    const env = c.env as Env;

    // Check admin exists FIRST (before rate limiting) — this is the primary guard
    const adminExists = await firstAdminExists(db);

    if (adminExists) {
        console.warn(`[SECURITY] Setup endpoint accessed after admin exists. Network: ${getClientNetworkForLog(c)}`);
        throw new ForbiddenError("An admin user already exists. Please use the login page.");
    }

    // The database is the setup authority and the first-admin bootstrap lock.
    await enforceAdminSetupRateLimit(db, getTrustedClientIp(c));
    await enforceSetupToken(c);

    const auth = createAuth(env, { appProviders: requestAppProviders(c) });

    const { name, email, password, store } = c.req.valid("json");
    const normalizedEmail = email.trim().toLowerCase();
    let setupClaim: ClaimedAdminSetup | null = null;
    let promotedUserId: string | null = null;

    try {
        setupClaim = await claimAdminSetup(db);

        const currentAdminExists = await firstAdminExists(db);
        if (currentAdminExists) {
            await markAdminSetupClaimCompleted(db, setupClaim, null);
            setupClaim = null;
            throw new ForbiddenError("An admin user already exists. Please use the login page.");
        }

        try {
            const credential = await prepareCredentialIdentity({
                name,
                email: normalizedEmail,
                password,
            }, { pepperKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>) });
            await completeAdminSetupClaimWithCredentialIdentity(
                db,
                setupClaim,
                credential,
            );
            promotedUserId = credential.userId;
            setupClaim = null;

            const { autoSeedRbacIfNeeded } = await import("@scalius/core/auth/rbac/auto-seed");
            await autoSeedRbacIfNeeded(db);

            const storeSetup = await applySetupStore(c, store);
            return created(c, { message: "Admin account created successfully", userId: credential.userId, storeSetup });
        } catch (error: unknown) {
            if (!isCredentialIdentityConflictError(error)) {
                throw error;
            }

            const existingUser = await db
                .select({ id: user.id })
                .from(user)
                .where(eq(user.email, normalizedEmail))
                .get();

            if (!existingUser) {
                throw error;
            }

            const currentAdminExists = await firstAdminExists(db);
            if (currentAdminExists) {
                throw new ForbiddenError("An admin user already exists. Please use the login page.");
            }

            const passwordMatchesExistingAccount = await verifyExistingSetupAccountPassword(
                auth,
                db,
                normalizedEmail,
                password,
            );
            if (!passwordMatchesExistingAccount) {
                throw new ConflictError(
                    "An account with this email already exists. Use that account's existing password or reset it before completing first-admin setup.",
                );
            }

            if (!setupClaim) {
                throw new ServiceUnavailableError("Admin setup claim is unavailable. Please retry setup.");
            }
            await completeAdminSetupClaimWithUserPromotion(db, setupClaim, {
                userId: existingUser.id,
                name,
            });
            promotedUserId = existingUser.id;
            setupClaim = null;

            const { autoSeedRbacIfNeeded } = await import("@scalius/core/auth/rbac/auto-seed");
            await autoSeedRbacIfNeeded(db);

            const storeSetup = await applySetupStore(c, store);
            return created(c, { message: "Admin account recovered successfully", userId: existingUser.id, storeSetup });
        }
    } catch (error) {
        if (setupClaim) {
            try {
                if (promotedUserId) {
                    await markAdminSetupClaimCompleted(db, setupClaim, promotedUserId);
                } else {
                    await markAdminSetupClaimFailed(db, setupClaim, error);
                }
            } catch (cleanupError) {
                console.warn("Failed to finalize setup claim:", cleanupError);
            }
        }
        throw error;
    }
});

export { app as adminAuthManagementRoutes, setupApp as authSetupRoutes };

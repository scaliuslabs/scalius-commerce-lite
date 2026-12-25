import { and, eq, gt, sql } from "drizzle-orm";

import {
  buildBatchGuard,
  isBatchGuardError,
  safeBatch,
  isDatabaseError,
  type Database,
} from "@scalius/database/client";
import {
  account,
  adminInvitations,
  adminSetupClaims,
  user,
  userRoles,
} from "@scalius/database/schema";

import { AppError, ConflictError, ValidationError } from "../errors";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, passwordProblem, type PasswordOwner } from "@scalius/shared/password-policy";
import { hashPassword, type PasswordHashOptions } from "./password-hash";
import type { ClaimedAdminSetup } from "./admin-setup";
import { INVITATION_MACHINE } from "./invitation-state";
import type { AccessStep } from "./rbac/access-step";

export const AUTH_PASSWORD_MIN_LENGTH = PASSWORD_MIN_LENGTH;
export const AUTH_PASSWORD_MAX_LENGTH = PASSWORD_MAX_LENGTH;
const SETUP_COMMIT_GUARD_CODE = "ADMIN_SETUP_CREDENTIAL_COMMIT_CONFLICT";

export interface PreparedCredentialIdentity {
  userId: string;
  accountRowId: string;
  name: string;
  normalizedEmail: string;
  passwordHash: string;
  createdAt: Date;
}

export interface PrepareCredentialIdentityInput {
  name: string;
  email: string;
  password: string;
  userId?: string;
  accountRowId?: string;
  createdAt?: Date;
}

export interface CreateInvitedAdminInput {
  invitedByUserId: string;
  roleId?: string;
  invitationId?: string;
  roleAssignmentId?: string;
}

export interface CompleteFirstAdminInput {
  nowSeconds?: number;
}

export class CredentialIdentityConflictError extends ConflictError {
  constructor() {
    super("A user with this email already exists");
    this.name = "CredentialIdentityConflictError";
  }
}

/**
 * Refuses a password a guesser tries first (`passwordProblem`). Every way to set
 * a staff password asks here: the first owner, a reset or invite link, and the
 * change in the account settings.
 */
export function assertNewPassword(password: string, owner: PasswordOwner): void {
  switch (passwordProblem(password, owner)) {
    case null: return;
    case "tooShort":
    case "tooLong":
      throw new ValidationError(`Password must be between ${AUTH_PASSWORD_MIN_LENGTH} and ${AUTH_PASSWORD_MAX_LENGTH} characters`);
    case "common": throw new AppError(400, "PASSWORD_TOO_COMMON", "This password is too easy to guess. Use a few unrelated words.");
    case "personal": throw new AppError(400, "PASSWORD_HAS_OWN_NAME", "Don't build the password from the shop's name, your name or your email.");
  }
}

/**
 * Prepare Better Auth-compatible credential rows without performing writes.
 * Callers can compose the returned values into a larger provider-native batch
 * so user, credential, and domain state share one commit boundary.
 */
export async function prepareCredentialIdentity(
  input: PrepareCredentialIdentityInput,
  /** How the password is hashed (default: this capacity's cost; pass the pepper key as the sign-in does). */
  hashOptions: PasswordHashOptions = {},
): Promise<PreparedCredentialIdentity> {
  const name = input.name.trim();
  const normalizedEmail = input.email.trim().toLowerCase();

  if (!name) throw new ValidationError("Name is required");
  if (!normalizedEmail) throw new ValidationError("Email is required");
  assertNewPassword(input.password, { name, email: normalizedEmail });

  return {
    userId: input.userId ?? crypto.randomUUID(),
    accountRowId: input.accountRowId ?? crypto.randomUUID(),
    name,
    normalizedEmail,
    passwordHash: await hashPassword(input.password, hashOptions),
    createdAt: input.createdAt ?? new Date(),
  };
}

/**
 * Create a blocked invited administrator, its credential, invitation, and
 * optional RBAC assignment in one atomic D1/Turso/PostgreSQL batch.
 */
export async function createInvitedAdminCredentialAccount(
  db: Database,
  credential: PreparedCredentialIdentity,
  input: CreateInvitedAdminInput,
  step: AccessStep = [],
): Promise<{ userId: string; invitationId: string; email: string }> {
  const invitationId = input.invitationId ?? `invite_${crypto.randomUUID()}`;
  const userInsert = db.insert(user).values({
    id: credential.userId,
    name: credential.name,
    email: credential.normalizedEmail,
    emailVerified: true,
    role: "admin",
    isSuperAdmin: false,
    mustChangePassword: true,
    mustEnrollTwoFactor: true,
    createdAt: credential.createdAt,
    updatedAt: credential.createdAt,
  });
  const accountInsert = db.insert(account).values({
    id: credential.accountRowId,
    userId: credential.userId,
    accountId: credential.userId,
    providerId: "credential",
    issuer: "local:credential",
    password: credential.passwordHash,
    createdAt: credential.createdAt,
    updatedAt: credential.createdAt,
  });
  const invitationInsert = db.insert(adminInvitations).values({
    id: invitationId,
    userId: credential.userId,
    invitedByUserId: input.invitedByUserId,
    name: credential.name,
    email: credential.normalizedEmail,
    status: INVITATION_MACHINE.initial[0],
    deliveryStatus: "pending",
    createdAt: credential.createdAt,
    updatedAt: credential.createdAt,
  });

  try {
    await safeBatch(db, [
      ...step,
      userInsert,
      accountInsert,
      invitationInsert,
      ...(input.roleId ? [db.insert(userRoles).values({
        id: input.roleAssignmentId ?? crypto.randomUUID(),
        userId: credential.userId,
        roleId: input.roleId,
        assignedBy: input.invitedByUserId,
        createdAt: credential.createdAt,
      })] : []),
    ] as unknown as Parameters<typeof safeBatch>[1]);
  } catch (error) {
    if (isDatabaseError(error, "unique")) {
      throw new CredentialIdentityConflictError();
    }
    throw error;
  }

  return {
    userId: credential.userId,
    invitationId,
    email: credential.normalizedEmail,
  };
}

/**
 * Create the first administrator and consume the active setup claim in one
 * guarded provider-native transaction. A lost/expired claim rolls back both
 * Better Auth rows instead of leaving an orphan account for a recovery pass.
 */
export async function completeAdminSetupClaimWithCredentialIdentity(
  db: Database,
  claim: ClaimedAdminSetup,
  credential: PreparedCredentialIdentity,
  input: CompleteFirstAdminInput = {},
): Promise<void> {
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const completion = db
    .update(adminSetupClaims)
    .set({
      status: "completed",
      claimId: null,
      claimExpiresAt: null,
      completedUserId: credential.userId,
      lastError: null,
      updatedAt: nowSeconds,
    })
    .where(and(
      eq(adminSetupClaims.singletonKey, claim.singletonKey),
      eq(adminSetupClaims.claimId, claim.claimId),
      eq(adminSetupClaims.status, "processing"),
      gt(adminSetupClaims.claimExpiresAt, nowSeconds),
    ));
  const commitGuard = buildBatchGuard(db, sql`EXISTS (
    SELECT 1 FROM ${adminSetupClaims}
    WHERE ${adminSetupClaims.singletonKey} = ${claim.singletonKey}
      AND ${adminSetupClaims.status} = 'completed'
      AND ${adminSetupClaims.claimId} IS NULL
      AND ${adminSetupClaims.completedUserId} = ${credential.userId}
  )`, SETUP_COMMIT_GUARD_CODE);

  try {
    await safeBatch(db, [
      db.insert(user).values({
        id: credential.userId,
        name: credential.name,
        email: credential.normalizedEmail,
        emailVerified: true,
        role: "admin",
        isSuperAdmin: true,
        createdAt: credential.createdAt,
        updatedAt: credential.createdAt,
      }),
      db.insert(account).values({
        id: credential.accountRowId,
        userId: credential.userId,
        accountId: credential.userId,
        providerId: "credential",
        issuer: "local:credential",
        password: credential.passwordHash,
        createdAt: credential.createdAt,
        updatedAt: credential.createdAt,
      }),
      completion,
      commitGuard,
    ] as const);
  } catch (error) {
    if (isDatabaseError(error, "unique")) {
      throw new CredentialIdentityConflictError();
    }
    if (isBatchGuardError(error, SETUP_COMMIT_GUARD_CODE)) {
      throw new ConflictError(
        "Admin setup claim expired or was replaced before account creation completed.",
      );
    }
    throw error;
  }
}

export function isCredentialIdentityConflictError(
  error: unknown,
): error is CredentialIdentityConflictError {
  return error instanceof CredentialIdentityConflictError;
}

/**
 * Rewrites a credential's stored hash with the password just verified, when
 * the stored one is not what this deployment writes now (a small capacity hash at standard capacity,
 * Better Auth's scrypt, an unkeyed hash). The write is a compare-and-set on
 * the old hash, so concurrent sign-ins cannot overwrite each other, and a
 * failure never fails the sign-in: the old hash still verifies next time.
 */
export async function upgradeStoredPasswordHash(
  db: Database,
  previousHash: string,
  password: string,
  hashOptions: PasswordHashOptions = {},
): Promise<boolean> {
  try {
    const next = await hashPassword(password, hashOptions);
    await db
      .update(account)
      .set({ password: next, updatedAt: new Date() })
      .where(and(
        eq(account.providerId, "credential"),
        eq(account.password, previousHash),
      ));
    return true;
  } catch {
    console.warn("[auth] Password hash upgrade failed; the current hash stays valid");
    return false;
  }
}

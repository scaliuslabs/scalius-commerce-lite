// Remove a staff member (Shopify "Remove staff"): their sign-in and access end
// for good, but the person row stays so orders, stock movements and other
// history keep naming who did what.

import { and, eq, sql } from "drizzle-orm";
import {
  buildBatchGuard,
  isBatchGuardError,
  safeBatch,
  type Database,
} from "@scalius/database/client";
import {
  account,
  adminFcmTokens,
  adminInvitations,
  scannerTokenClaims,
  twoFactor,
  user,
  userPermissions,
  userRoles,
  verification,
} from "@scalius/database/schema";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { deleteStaffPreferencesStatement } from "../../modules/settings";
import { RESET_LINK_PREFIX } from "../reset-token-markers";
import { startsWithText } from "../../utils/text-match";
import type { AccessStep } from "./access-step";
import { INVITATION_MACHINE, invitationCan } from "../invitation-state";
import { endStaffSignIns } from "../app-sign-ins";

/** The removed person's email is released so the address can be invited again. */
export function removedStaffEmail(userId: string): string {
  return `removed-${userId}@staff.invalid`;
}

export async function removeStaffMember(
  db: Database,
  input: { actorId: string; userId: string },
  step: AccessStep = [],
): Promise<{ name: string }> {
  const { actorId, userId } = input;
  if (userId === actorId) throw new ValidationError("You can't remove yourself");

  const target = await db
    .select({ id: user.id, name: user.name, isSuperAdmin: user.isSuperAdmin })
    .from(user)
    .where(eq(user.id, userId))
    .get();
  if (!target) throw new NotFoundError("Staff member not found");
  if (target.isSuperAdmin) throw new ValidationError("The store owner can't be removed");

  const removedAt = new Date();
  try {
    await safeBatch(db, [
      ...step,
      // The owner check again, atomically with the writes.
      buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${user} WHERE ${user.id} = ${userId} AND ${user.isSuperAdmin} = ${false}
      )`, "STAFF_REMOVAL_CONFLICT"),
      ...endStaffSignIns(db, userId),
      db.delete(account).where(eq(account.userId, userId)),
      db.delete(twoFactor).where(eq(twoFactor.userId, userId)),
      db.delete(userRoles).where(eq(userRoles.userId, userId)),
      db.delete(userPermissions).where(eq(userPermissions.userId, userId)),
      db.delete(adminFcmTokens).where(eq(adminFcmTokens.userId, userId)),
      db.delete(scannerTokenClaims).where(eq(scannerTokenClaims.adminId, userId)),
      deleteStaffPreferencesStatement(db, userId),
      db.delete(verification).where(and(
        startsWithText(verification.identifier, RESET_LINK_PREFIX),
        eq(verification.value, userId),
      )),
      db.update(adminInvitations)
        .set({ status: INVITATION_MACHINE.moves.revoke.to, revokedAt: removedAt, updatedAt: removedAt })
        .where(and(eq(adminInvitations.userId, userId), invitationCan("revoke"))),
      db.update(user)
        .set({
          email: removedStaffEmail(userId),
          emailVerified: false,
          image: null,
          role: "user",
          banned: true,
          banReason: "Removed from staff",
          banExpires: null,
          twoFactorEnabled: false,
          twoFactorMethod: null,
          mustChangePassword: false,
          mustEnrollTwoFactor: false,
          updatedAt: sql`unixepoch()`,
        })
        .where(eq(user.id, userId)),
    ] as unknown as Parameters<typeof safeBatch>[1]);
  } catch (error) {
    if (isBatchGuardError(error, "STAFF_REMOVAL_CONFLICT")) {
      throw new ConflictError("This person's access changed. Refresh and try again");
    }
    throw error;
  }

  return { name: target.name };
}

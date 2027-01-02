import { and, eq, inArray, ne } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { adminInvitations } from "@scalius/database/schema";
import { defineMachine } from "@scalius/shared/machine";

/** `admin_invitations.status`: an administrator invitation is answered once. */
export const INVITATION_MACHINE = defineMachine({
  name: "administrator invitation",
  states: ["pending", "accepted", "revoked"],
  initial: ["pending"],
  final: ["accepted", "revoked"],
  moves: {
    // The invitee set their first password.
    accept: { from: ["pending"], to: "accepted" },
    // Cancelled before it was accepted, or its invitee removed from staff.
    revoke: { from: ["pending"], to: "revoked" },
  },
});

/** An invitation whose state allows `move`: every writer's update names the move's source states. */
export function invitationCan(move: keyof typeof INVITATION_MACHINE.moves) {
  return inArray(adminInvitations.status, [...INVITATION_MACHINE.moves[move].from]);
}

/**
 * Whether the store requires two-step verification of this person. Staff the
 * store invited enrol at their first sign-in and may never turn it off; the
 * first admin and people the sign-in service sent may do without. A revoked
 * invitation does not count.
 */
export async function twoFactorRequiredFor(db: Database, userId: string): Promise<boolean> {
  return Boolean(await db
    .select({ id: adminInvitations.id })
    .from(adminInvitations)
    .where(and(eq(adminInvitations.userId, userId), ne(adminInvitations.status, INVITATION_MACHINE.moves.revoke.to)))
    .get());
}

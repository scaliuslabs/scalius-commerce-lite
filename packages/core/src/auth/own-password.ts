// Whose password is where. Somebody who comes by the sign-in service (the
// identity handoff) has one password, and it is there: a second one here,
// never asked for, would open the store past whatever that service asks for.
// Somebody the store invited chose a password of this store, or still may.
import { and, eq, exists, isNotNull, notExists, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { account, adminInvitations, user } from "@scalius/database/schema";
import type { IdentityHandoffConfig } from "@scalius/shared/platform-config";
import { IDENTITY_HANDOFF_ACCOUNT_PROVIDER } from "./identity-handoff";
import { invitationCan } from "./invitation-state";

const ownPassword = (db: Database, userId: string) => db
  .select({ found: sql`1` })
  .from(account)
  .where(and(eq(account.userId, userId), eq(account.providerId, "credential"), isNotNull(account.password)));

/** Whether this person has a password of this store. */
export async function hasOwnPassword(db: Database, userId: string): Promise<boolean> {
  return Boolean(await ownPassword(db, userId).get());
}

/**
 * Whether this person's only way in is the sign-in service, so that nothing
 * here may give them a password. False while the service is off: a store that
 * moved to its owner's own hosting lets them choose one by email like anybody.
 */
export async function passwordIsAtSignInService(
  db: Database,
  service: Pick<IdentityHandoffConfig, "enabled"> | undefined,
  userId: string,
): Promise<boolean> {
  if (!service?.enabled) return false;
  const row = await db
    .select({ id: user.id })
    .from(user)
    .where(and(
      eq(user.id, userId),
      exists(db.select({ found: sql`1` }).from(account)
        .where(and(eq(account.userId, userId), eq(account.providerId, IDENTITY_HANDOFF_ACCOUNT_PROVIDER)))),
      notExists(ownPassword(db, userId)),
      // The store asked them to choose one: that invitation goes on working.
      notExists(db.select({ found: sql`1` }).from(adminInvitations)
        .where(and(eq(adminInvitations.userId, userId), invitationCan("accept")))),
    ))
    .get();
  return Boolean(row);
}

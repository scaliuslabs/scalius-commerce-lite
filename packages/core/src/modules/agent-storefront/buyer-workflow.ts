import type { Database } from "@scalius/database/client";
import {
  agentStorefrontContexts,
  agentStorefrontContinuations,
  agentStorefrontOrderGrants,
  customerSessions,
  customers,
  orders,
} from "@scalius/database/schema";
import { and, eq, gt, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from "../../errors";
import { createAgentStorefrontBootstrap } from "./bootstrap";

type ContextRow = typeof agentStorefrontContexts.$inferSelect;

const PAYMENT_CONTINUATION_TTL_MS = 30 * 60 * 1_000;

function toEpochSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1_000);
}

async function loadOwnedContext(
  db: Database,
  grantId: string,
  contextId: string,
): Promise<ContextRow> {
  const row = await db.select().from(agentStorefrontContexts)
    .where(eq(agentStorefrontContexts.id, contextId))
    .get();
  if (!row) throw new NotFoundError("Storefront context not found.");
  if (row.grantId !== grantId) throw new ForbiddenError("This connection does not own the storefront context.");
  return row;
}

async function liveContextCustomer(
  db: Database,
  row: ContextRow,
): Promise<{ id: string; phone: string | null; taxExempt: boolean; taxExemptionId: string | null } | null> {
  if (!row.customerSessionTokenHash) return null;
  const result = await db.select({ id: customers.id, phone: customers.phone, taxExempt: customers.taxExempt, taxExemptionId: customers.taxExemptionId })
    .from(customerSessions)
    .innerJoin(customers, eq(customerSessions.customerId, customers.id))
    .where(and(
      eq(customerSessions.tokenHash, row.customerSessionTokenHash),
      isNull(customerSessions.revokedAt),
      gt(customerSessions.expiresAt, toEpochSeconds(new Date())),
      isNull(customers.deletedAt),
    ))
    .get();
  return result ?? null;
}

function paymentContinuationExpiry(now: Date, contextExpiry: Date): Date {
  return new Date(Math.min(contextExpiry.getTime(), now.getTime() + PAYMENT_CONTINUATION_TTL_MS));
}

export async function createAgentStorefrontContinuation(
  db: Database,
  grantId: string,
  contextId: string,
  input: {
    kind: "customer_auth" | "payment" | "payment_recovery";
    orderId?: string | null;
    now?: Date;
  },
): Promise<{
  id: string;
  kind: typeof input.kind;
  status: "pending";
  expiresAt: string;
  bootstrapCode: string;
}> {
  const now = input.now ?? new Date();
  const context = await loadOwnedContext(db, grantId, contextId);
  if (context.status !== "active" || context.closedAt || context.expiresAt <= now) {
    throw new ConflictError("This storefront context is not active.");
  }
  if (input.kind === "payment" && input.orderId) {
    const grant = await db.select({ orderId: agentStorefrontOrderGrants.orderId })
      .from(agentStorefrontOrderGrants)
      .where(and(
        eq(agentStorefrontOrderGrants.contextId, contextId),
        eq(agentStorefrontOrderGrants.orderId, input.orderId),
        gt(agentStorefrontOrderGrants.expiresAt, now),
      ))
      .get();
    const customer = grant ? null : await liveContextCustomer(db, context);
    const customerOrder = customer ? await db.select({ id: orders.id }).from(orders)
      .where(and(
        eq(orders.id, input.orderId),
        eq(orders.accountOwnerCustomerId, customer.id),
        isNull(orders.deletedAt),
      ))
      .get() : null;
    if (!grant && !customerOrder) throw new UnauthorizedError("This context is not authorized for that order.");
  }
  const expiresAt = paymentContinuationExpiry(now, context.expiresAt);
  // Bootstrap codes are one-time secrets and are never stored in plaintext, so
  // a new begin request must mint a new continuation instead of returning an
  // existing row whose bootstrap code cannot be recovered.
  const id = `acn_${nanoid(20)}`;
  const bootstrap = await createAgentStorefrontBootstrap(id, nanoid(43));
  const row = await db.insert(agentStorefrontContinuations).values({
    id,
    contextId,
    kind: input.kind,
    orderId: input.orderId ?? null,
    status: "pending",
    expiresAt,
    bootstrapCodeHash: bootstrap.codeHash,
    createdAt: now,
    updatedAt: now,
  }).returning({
    id: agentStorefrontContinuations.id,
    kind: agentStorefrontContinuations.kind,
    status: agentStorefrontContinuations.status,
    expiresAt: agentStorefrontContinuations.expiresAt,
  }).get();
  if (!row) throw new ServiceUnavailableError("The secure storefront step could not be started.");
  return {
    id: row.id,
    kind: row.kind,
    status: "pending",
    expiresAt: row.expiresAt.toISOString(),
    bootstrapCode: bootstrap.code,
  };
}

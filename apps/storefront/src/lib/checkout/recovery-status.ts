import { sha256Hex } from "@scalius/shared/hash";
import type { HostedPaymentRecoverySession } from "./session-state";

/** Only a durable, cancelled and archived unpaid order permits starting over. */
export async function inspectCheckoutRecovery(
  recovery: HostedPaymentRecoverySession,
): Promise<{ status: "expired" | "unknown" } | { status: "active"; orderNumber: number | null }> {
  if (!recovery.checkoutId) return { status: "unknown" };
  try {
    const statusToken = `cst_${await sha256Hex(recovery.checkoutId.trim())}`;
    const response = await fetch("/api/checkout/recovery-status", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ statusToken }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) return { status: "unknown" };
    const payload = await response.json() as {
      success?: boolean;
      data?: { orderId?: unknown; status?: unknown; orderNumber?: unknown };
    } | null;
    if (payload?.success !== true || payload.data?.orderId !== recovery.orderId) return { status: "unknown" };
    if (payload.data.status === "expired") return { status: "expired" };
    if (payload.data.status !== "completed") return { status: "unknown" };
    return { status: "active", orderNumber: typeof payload.data.orderNumber === "number" ? payload.data.orderNumber : null };
  } catch {
    return { status: "unknown" };
  }
}

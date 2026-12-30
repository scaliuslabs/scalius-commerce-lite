import { useSyncExternalStore } from "react";

/** The one page banner of the order page. */
export interface OrderNotice {
  text: string;
  /** A warning says why an action without its own dialog failed; a success what an edit came to. */
  tone: "warning" | "success";
  /** What staff do next, offered beside the words. */
  next?: { action: "refund" | "paymentLink"; label: string };
}

/**
 * Why the last action without its own dialog failed (e.g. "This order changed.
 * Reload to see the latest."), or what an edit just saved came to. Dialogs show
 * their own errors; this is for the status menu, the next-step button, message
 * retries and similar one-click actions.
 */
const notices = new Map<string, OrderNotice>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function showOrderNotice(orderId: string, text: string, more: Partial<Omit<OrderNotice, "text">> = {}): void {
  notices.set(orderId, { text, tone: "warning", ...more });
  emit();
}

export function clearOrderNotice(orderId: string): void {
  if (notices.delete(orderId)) emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOrderNotice(orderId: string): OrderNotice | null {
  return useSyncExternalStore(
    subscribe,
    () => notices.get(orderId) ?? null,
    () => null,
  );
}

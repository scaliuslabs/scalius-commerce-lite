// Test-only: an app that follows `orders.list` as the docs say to
// (packages/plugin-sdk/docs/commerce-hooks.md, "Following a list"): the first
// sync asks from the beginning of time, the pages are walked by cursor, and the
// next sync starts at the last `updatedAt` it saw.
import { OpenAPIHono } from "@hono/zod-openapi";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { adminResourceRoutes } from "./resources";

export type FollowedOrder = { id: string; status: string; updatedAt: string };

export class Follower {
  /** The app's copy: each order's status as it last heard it. */
  readonly copy = new Map<string, string>();
  /** How often each order came. */
  readonly heard = new Map<string, number>();
  private since = "1970-01-01T00:00:00.000Z";
  constructor(private readonly db: Database, private readonly limit: number) {}

  /** One sync: every page until there is no next cursor; `between` runs after each page. */
  async sync(between: (page: FollowedOrder[]) => unknown = () => undefined): Promise<void> {
    const app = new OpenAPIHono<{ Bindings: Env }>();
    app.use("*", async (c, next) => { c.set("db", this.db as never); await next(); });
    app.route("/", adminResourceRoutes);
    const updatedSince = this.since;
    let cursor: string | null = null;
    do {
      const response = await app.request(`/orders?${new URLSearchParams({ limit: String(this.limit), updatedSince, ...(cursor ? { cursor } : {}) })}`);
      expect(response.status).toBe(200);
      const { data } = await response.json() as { data: { orders: FollowedOrder[]; nextCursor: string | null } };
      for (const order of data.orders) {
        this.copy.set(order.id, order.status);
        this.heard.set(order.id, (this.heard.get(order.id) ?? 0) + 1);
        this.since = order.updatedAt;
      }
      cursor = data.nextCursor;
      await between(data.orders);
    } while (cursor);
  }
}

export const placeSql = (id: string) => `INSERT INTO orders (id, customer_name, customer_phone, requires_shipping, status, created_at, updated_at) VALUES ('${id}', 'Buyer', '+8801712345678', 0, 'pending', unixepoch(), unixepoch())`;
/** Any word is a status here: each change is told from the one before. */
export const changeSql = (id: string, status: string) => `UPDATE orders SET status = '${status}', updated_at = unixepoch() WHERE id = '${id}'`;
export const STATUSES = ["pending", "confirmed", "shipped", "delivered", "completed"] as const;

/** mulberry32: one seed, one walk. */
export function randomOf(seed: number) {
  let state = seed * 2_654_435_761 >>> 0;
  return (bound: number) => {
    state = state + 0x6d2b79f5 >>> 0;
    let t = Math.imul(state ^ state >>> 15, state | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return Math.floor(((t ^ t >>> 14) >>> 0) / 4_294_967_296 * bound);
  };
}

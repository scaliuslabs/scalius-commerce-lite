/**
 * One process of order-rush.mjs's buyers. Each buyer is a new person with a new browser, over and over: quote the cart,
 * place the order, wait for the answer, let the work after the answer finish, and the next one starts. Every request
 * goes through the API's own Worker entry; only what the Worker is given is a stand-in: open connections
 * (order-rush-connection.ts), a memory Cache API as every Cloudflare location has one, a mailer and a listener that
 * answer at once, and rate limiters that let everybody pass.
 */
import { performance, type EventLoopUtilization } from "node:perf_hooks";
import ApiWorker from "../apps/api/src/worker";
import type { PostgresConnection } from "../packages/database/src/postgres-connection";
import { runStorefrontContextCheckout, type StorefrontContextSession } from "../packages/shared/src/storefront-context-checkout";
import { asked, closeConnections, openConnections, refused, type Plans, type Trips } from "./order-rush-connection";
import { ADDRESSES, CREDENTIAL_ENCRYPTION_KEY, LISTENER_URL, PLACE, PRICE, SCALIUS_SECRET, productId, variantId } from "./order-rush-shop.mjs";

interface Plan {
  /** This run's name: its buyers carry it, so its orders can be told from every other. */
  run: string;
  /** This process's own: as in a deployment, one copy of the Worker serves one store. */
  url: string;
  buyers: number;
  connections: number;
  trips: Trips;
  plans: Plans;
  products: number;
  lines: number;
}

/** One order as the buyer saw it. */
interface Outcome {
  /** The order's id; null when none was placed. */
  order: string | null;
  /** Why not: the HTTP status and the store's own code. */
  refusal: string | null;
  soldOut: boolean;
  /** Epoch milliseconds of the answer. */
  at: number;
  quoteMs: number;
  placeMs: number;
  afterMs: number;
}

interface WorkerLike { env: unknown; ctx: unknown; fetch(request: Request): Promise<Response> }
type Answer = { data?: Record<string, unknown>; error?: { code?: string; message?: string; details?: { itemIssues?: Array<{ code?: string }> } } } | null;

const outcomes: Outcome[] = [];
/** What the store logged and what failed after an answer, by its first line. */
const notes = new Map<string, number>();
const note = (...parts: unknown[]) => {
  const line = parts.map((part) => part instanceof Error ? `${part.name}: ${part.message}` : typeof part === "string" ? part : JSON.stringify(part)).join(" ").split("\n")[0]!
    .replace(/\b[a-z]{2,6}_[\w-]{8,}|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, "…").slice(0, 400);
  if (notes.has(line) || notes.size < 50) notes.set(line, (notes.get(line) ?? 0) + 1);
};
console.log = console.info = console.debug = () => undefined;
console.warn = console.error = note;

const outside = { mails: 0, heard: 0 };
globalThis.fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(LISTENER_URL)) throw new Error(`The order rush sends nothing outside: ${new URL(url).host}`);
  outside.heard += 1;
  return new Response(null, { status: 204 });
};

/** The Cache API in memory: what the Worker keeps for a location, until its max-age. */
function memoryCache(): Pick<Cache, "match" | "put" | "delete"> {
  const kept = new Map<string, { until: number; body: ArrayBuffer; status: number; headers: [string, string][] }>();
  const key = (request: RequestInfo | URL) => (request instanceof Request ? request.url : String(request));
  return {
    async match(request) {
      const hit = kept.get(key(request));
      return hit && hit.until > Date.now() ? new Response(hit.body, hit) : undefined;
    },
    async put(request, response) {
      const seconds = Number(/max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1] ?? 0);
      kept.set(key(request), { until: Date.now() + seconds * 1_000, body: await response.arrayBuffer(), status: response.status, headers: [...response.headers] });
    },
    async delete(request) {
      return kept.delete(key(request));
    },
  };
}
const named = new Map<string, ReturnType<typeof memoryCache>>();
const openCache = (name: string) => named.get(name) ?? named.set(name, memoryCache()).get(name)!;
Object.assign(globalThis, { caches: { default: openCache("default"), open: async (name: string) => openCache(name) } });

const pass = { limit: async () => ({ success: true }) };
const nothing = { get: async () => null, head: async () => null, put: async () => null, delete: async () => undefined, list: async () => ({ objects: [], truncated: false }) };
const envFor = (POSTGRES_CONNECTION: PostgresConnection) => ({
  POSTGRES_CONNECTION,
  SCALIUS_SECRET,
  CREDENTIAL_ENCRYPTION_KEY,
  CF_VERSION_METADATA: { id: "order-rush", tag: "", timestamp: "" },
  RL_STANDARD: pass,
  RL_STRICT: pass,
  BUCKET: nothing,
  EMAIL: { send: async () => { outside.mails += 1; return { messageId: `m_${outside.mails}` }; } },
});

const random = (below: number) => Math.floor(Math.random() * below);

function cart(plan: Plan): Array<{ cartKey: string; productId: string; variantId: string; quantity: number; price: number }> {
  const chosen = new Set<number>();
  while (chosen.size < Math.min(plan.lines, plan.products)) chosen.add(random(plan.products));
  return [...chosen].map((product, index) => ({ cartKey: `line:${index}`, productId: productId(product), variantId: variantId(product), quantity: 1, price: PRICE }));
}

/** One buyer's whole visit to the checkout. */
async function buy(plan: Plan, env: unknown): Promise<Outcome> {
  const after: Promise<unknown>[] = [];
  const worker = new (ApiWorker as unknown as new () => WorkerLike)();
  worker.env = env;
  worker.ctx = {
    waitUntil: (work: Promise<unknown>) => { after.push(work.catch((error: unknown) => note("after the answer:", error))); },
    passThroughOnException: () => undefined, props: {}, exports: {},
  };
  const headers = { "CF-Connecting-IP": `10.${random(256)}.${random(256)}.${1 + random(254)}`, Origin: ADDRESSES.storefrontUrl };
  const fetchApi = (path: string, init: RequestInit) => worker.fetch(new Request(`${ADDRESSES.apiUrl}${path}`, init));
  const customerPhone = `+8801${3 + random(7)}${String(random(100_000_000)).padStart(8, "0")}`;
  const request = { customerPhone, items: cart(plan), ...PLACE, discountCodes: [] };

  const started = performance.now();
  let session: StorefrontContextSession | null = null;
  let quoteMs = 0;
  let placeMs = 0;
  let answer: Answer = null;
  let status = 0;
  try {
    const quoted = await runStorefrontContextCheckout(fetchApi, session, "quote", request, { headers });
    session = quoted.session;
    status = quoted.response.status;
    answer = await quoted.response.json() as Answer;
    quoteMs = performance.now() - started;
    if (status === 200) {
      const quote = answer!.data!;
      const placed = await runStorefrontContextCheckout(fetchApi, session, "submit", {
        ...request,
        checkoutRequestId: `rush_${crypto.randomUUID()}`,
        expectedQuoteFingerprint: quote.quoteFingerprint,
        ...(quote.amountDueMinor === undefined ? {} : { expectedAmountDueMinor: quote.amountDueMinor }),
        customerName: plan.run, customerEmail: `${customerPhone.slice(1)}@example.com`,
        shippingAddress: "House 1, Road 2, Gulshan", notes: null, paymentMethod: "cod",
      }, { headers, expectedRevision: quote.contextRevision as number });
      status = placed.response.status;
      answer = await placed.response.json() as Answer;
      placeMs = performance.now() - started - quoteMs;
    }
  } catch (error) {
    note("no answer:", error);
    status = 0;
  }
  const at = Date.now();
  const answered = performance.now();
  // The work may hand over more work.
  while (after.length > 0) await Promise.all(after.splice(0));
  const order = status === 201 ? String(answer?.data?.orderId ?? "") : null;
  return {
    order, at, quoteMs, placeMs, afterMs: performance.now() - answered,
    refusal: order ? null : status === 0 ? "no answer" : `${status} ${answer?.error?.code ?? "?"}: ${answer?.error?.message ?? ""}`.slice(0, 200),
    soldOut: !order && (answer?.error?.details?.itemIssues ?? []).some(({ code }) => code === "quantity_unavailable"),
  };
}

let plan: Plan;
let connection: PostgresConnection;

/** Buyers arrive over `rampMs`, then each buys again and again until `until`. */
async function rush(rampMs: number, from: number, until: number): Promise<void> {
  let idle: EventLoopUtilization | undefined;
  let cpu: NodeJS.CpuUsage | undefined;
  let busy = 0;
  let cpuMs = 0;
  setTimeout(() => { idle = performance.eventLoopUtilization(); cpu = process.cpuUsage(); }, from - Date.now());
  setTimeout(() => {
    busy = performance.eventLoopUtilization(idle).utilization;
    const used = process.cpuUsage(cpu);
    cpuMs = (used.user + used.system) / 1_000;
  }, until - Date.now());
  const env = envFor(connection);
  await Promise.all(Array.from({ length: plan.buyers }, async (_, index) => {
    await new Promise((resolve) => setTimeout(resolve, (rampMs * index) / plan.buyers));
    while (Date.now() < until) {
      const outcome = await buy(plan, env);
      outcomes.push(outcome);
      // A store that fails answers at once: nobody presses again faster than this.
      if (outcome.refusal && !outcome.soldOut) await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }));
  await closeConnections();
  process.send!({ kind: "done", outcomes, asked, refused, outside, notes: Object.fromEntries(notes), busy, cpuMs, rssMb: Math.round(process.memoryUsage().rss / 2 ** 20) });
}

async function begin(chosen: Plan): Promise<void> {
  plan = chosen;
  connection = await openConnections(plan.url, plan.connections, plan.trips, plan.plans);
  process.send!({ kind: "ready" });
}

process.on("message", (message: { kind: "plan"; plan: Plan } | { kind: "go"; rampMs: number; from: number; until: number }) => {
  void (message.kind === "go" ? rush(message.rampMs, message.from, message.until) : begin(message.plan));
});
process.on("disconnect", () => process.exit());

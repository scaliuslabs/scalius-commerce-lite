// The seeded demo store the merchant tasks run against: the real migrations
// on the test D1, one super-admin owner with 2FA, and one agent grant per
// access level, resolved by the real principal code on every call.

import { Buffer } from "node:buffer";
import type { DatabaseSync } from "node:sqlite";
import { createSqliteD1Database } from "@scalius/database/testing/sqlite-d1";
import type { Database } from "@scalius/database/client";
import { getAllPermissionNames } from "@scalius/core/auth/rbac/permissions";
import { resolveGrantSelection } from "@scalius/core/modules/agent-access";
import { deriveRuntimeSecrets } from "@scalius/shared/runtime-secrets";
import type { AgentOAuthProps } from "../types";

export const EVAL_OWNER_ID = "00000000-0000-4000-8000-0000000e7a11";
const EVAL_API_ORIGIN = "https://api.eval.test";

/** Operator is the spec's grant; Full and Custom record where a task needs more. */
export type EvalGrant = "operator" | "full" | "custom";

const EVAL_GRANT_IDS: Record<EvalGrant, string> = {
  operator: "agr_evaloperator00000000",
  full: "agr_evalfullaccess000000",
  custom: "agr_evalcustomscopes0000",
};

export interface EvalStore {
  sqlite: DatabaseSync;
  db: Database;
  env: Env;
  ctx: ExecutionContext;
  /** Background work handed to waitUntil, settled between tasks. */
  settle(): Promise<void>;
  grants: Record<EvalGrant, { permissions: string[]; riskCeiling: string }>;
  useGrant(grant: EvalGrant): void;
  /** The every-minute cron's bulk-run drain, run until idle. */
  drainBulkRuns(): Promise<void>;
  close(): void;
}

/** An in-memory R2 bucket: put/get/head/delete for agent artifacts, multipart for media uploads. */
function memoryBucket() {
  type Stored = { bytes: Uint8Array; httpMetadata: Record<string, unknown>; customMetadata: Record<string, string> };
  type Options = { httpMetadata?: Record<string, unknown>; customMetadata?: Record<string, string> };
  const objects = new Map<string, Stored>();
  const uploads = new Map<string, { key: string; options: Options; parts: Map<number, Uint8Array> }>();
  const bytesOf = async (value: unknown): Promise<Uint8Array> => {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof value === "string") return new TextEncoder().encode(value);
    return new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
  };
  const head = (key: string, stored: Stored) => ({
    key,
    size: stored.bytes.byteLength,
    etag: `etag-${key}`,
    httpEtag: `"etag-${key}"`,
    uploaded: new Date(),
    httpMetadata: stored.httpMetadata,
    customMetadata: stored.customMetadata,
  });
  const object = (key: string, stored: Stored) => ({
    ...head(key, stored),
    body: new Response(stored.bytes.slice()).body,
    arrayBuffer: async () => stored.bytes.slice().buffer,
    text: async () => new TextDecoder().decode(stored.bytes),
  });
  const store = (key: string, bytes: Uint8Array, options: Options = {}) => {
    const stored = { bytes, httpMetadata: options.httpMetadata ?? {}, customMetadata: options.customMetadata ?? {} };
    objects.set(key, stored);
    return head(key, stored);
  };
  const multipart = (key: string, uploadId: string) => ({
    key,
    uploadId,
    async uploadPart(partNumber: number, value: unknown) {
      const upload = uploads.get(uploadId);
      if (!upload) throw new Error("The specified multipart upload does not exist.");
      upload.parts.set(partNumber, await bytesOf(value));
      return { partNumber, etag: `part-${uploadId}-${partNumber}` };
    },
    async complete(parts: Array<{ partNumber: number }>) {
      const upload = uploads.get(uploadId);
      if (!upload) throw new Error("The specified multipart upload does not exist.");
      const chunks = parts.map(({ partNumber }) => upload.parts.get(partNumber) ?? new Uint8Array());
      const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
      chunks.reduce((offset, chunk) => (bytes.set(chunk, offset), offset + chunk.byteLength), 0);
      uploads.delete(uploadId);
      return store(key, bytes, upload.options);
    },
    async abort() {
      uploads.delete(uploadId);
    },
  });
  return {
    async put(key: string, value: unknown, options?: Options) {
      return store(key, await bytesOf(value), options);
    },
    async get(key: string) {
      const stored = objects.get(key);
      return stored ? object(key, stored) : null;
    },
    async head(key: string) {
      const stored = objects.get(key);
      return stored ? head(key, stored) : null;
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    async createMultipartUpload(key: string, options: Options = {}) {
      const uploadId = `upl-${uploads.size + 1}-${key}`;
      uploads.set(uploadId, { key, options, parts: new Map() });
      return multipart(key, uploadId);
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      return multipart(key, uploadId);
    },
  };
}

/**
 * The services the tasks connect, answered in-process: Pathao's sandbox (a token, then one consignment per booking) and
 * Meta's check of a pixel's token (it takes the token and refuses the empty call). Other hosts go out as usual.
 */
function fakeServices(): () => void {
  const original = globalThis.fetch;
  let consignments = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "graph.facebook.com") return Response.json({ error: { code: 100, message: "(#100) param data must be non-empty." } }, { status: 400 });
    if (url.hostname !== "courier-api-sandbox.pathao.com") return original(input, init);
    if (url.pathname === "/aladdin/api/v1/issue-token") return Response.json({ access_token: "eval-pathao-token", expires_in: 3600 });
    if (url.pathname === "/aladdin/api/v1/orders") {
      consignments += 1;
      return Response.json({ code: 200, data: { consignment_id: `DLEVAL${1000 + consignments}`, order_status: "Pending", delivery_fee: 60 } });
    }
    return new Response("not part of the eval's Pathao", { status: 599 });
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

export async function createEvalStore(): Promise<EvalStore> {
  const harness = createSqliteD1Database();
  const { sqlite, db } = harness;
  const background: Promise<unknown>[] = [];
  const now = Math.floor(Date.now() / 1000);

  sqlite.prepare(`INSERT INTO user (id, name, email, email_verified, is_super_admin, two_factor_enabled, created_at, updated_at)
    VALUES (?, 'Ayesha Owner', 'owner@eval.test', 1, 1, 1, ?, ?)`).run(EVAL_OWNER_ID, now - 86_400, now - 86_400);

  const all = getAllPermissionNames();
  const selections = {
    operator: resolveGrantSelection({ resource: "dashboard", preset: "operator" }, all, "oauth"),
    full: resolveGrantSelection({ resource: "dashboard", preset: "full" }, all, "oauth"),
    // Custom is the only grant that reaches the opt-in scopes (inbox, review moderation).
    custom: resolveGrantSelection({ resource: "dashboard", preset: "custom", permissions: all, riskCeiling: "security" }, all, "oauth"),
  };
  const grants = {} as EvalStore["grants"];
  for (const [grant, selection] of Object.entries(selections) as Array<[EvalGrant, typeof selections.operator]>) {
    sqlite.prepare(`INSERT INTO agent_grants (id, kind, owner_user_id, resource, label, oauth_client_id, oauth_redirect_uris_json,
      preset, permissions_json, risk_ceiling, authority_revision, status, expires_at, created_at, updated_at)
      VALUES (?, 'oauth', ?, 'dashboard', ?, 'eval-client', '[]', ?, ?, ?, 1, 'active', ?, ?, ?)`)
      .run(EVAL_GRANT_IDS[grant], EVAL_OWNER_ID, `Eval ${grant}`, selection.preset, JSON.stringify(selection.permissions),
        selection.riskCeiling, now + 86_400, now - 60, now - 60);
    grants[grant] = { permissions: selection.permissions, riskCeiling: selection.riskCeiling };
  }

  // The Worker derives every runtime secret from SCALIUS_SECRET at entry; the
  // in-process app skips that entry, so derive them here the same way.
  const masterSecret = "agent-eval-master-secret-0123456789abcdef";
  const env = {
    ...(await deriveRuntimeSecrets(masterSecret)),
    DB: harness.binding,
    PUBLIC_API_BASE_URL: EVAL_API_ORIGIN,
    STOREFRONT_URL: "https://shop.eval.test",
    BETTER_AUTH_URL: "https://admin.eval.test",
    SCALIUS_SECRET: masterSecret,
    CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
    RL_STANDARD: { limit: async () => ({ success: true }) },
    BUCKET: memoryBucket(),
  } as unknown as Env;
  // As the MCP handler receives it: the OAuth props the resource server
  // verified for the active grant (useGrant swaps them).
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => { background.push(promise); },
    passThroughOnException: () => {},
    props: {} as AgentOAuthProps | Record<string, never>,
    exports: {},
  };
  const restoreFetch = fakeServices();

  const store: EvalStore = {
    sqlite,
    db,
    env,
    ctx: ctx as unknown as ExecutionContext,
    grants,
    async settle() {
      while (background.length > 0) await Promise.allSettled(background.splice(0));
    },
    async drainBulkRuns() {
      const { drainBulkRuns } = await import("../../bulk-runs/engine");
      for (let tick = 0; tick < 5; tick += 1) await drainBulkRuns(db, 21);
      await store.settle();
    },
    useGrant(grant) {
      const props: AgentOAuthProps = {
        grantId: EVAL_GRANT_IDS[grant],
        ownerUserId: EVAL_OWNER_ID,
        resource: "dashboard",
        permissions: [...grants[grant].permissions].sort(),
        riskCeiling: grants[grant].riskCeiling as AgentOAuthProps["riskCeiling"],
        audience: [`${EVAL_API_ORIGIN}/api/v1/mcp/dashboard`],
      };
      ctx.props = props;
    },
    close() {
      restoreFetch();
      sqlite.close();
    },
  };
  return store;
}

// apps/api/src/hono-env.d.ts
// Hono context augmentation for the API worker.
//
// The Cloudflare `Env` bindings are declared exactly once, in
// `apps/api/src/env.d.ts`. This file only augments Hono's context variable map
// and references that single global `Env`.

import "@cloudflare/workers-types";
import type { Database } from "@scalius/database/client";
import type { DatabaseCalls } from "@scalius/database/read-observer";
import type { AgentPrincipal, PluginPrincipal } from "./agent-access/types";

// Extend Hono's context variable map for type-safe c.get("db")
declare module "hono" {
  interface ContextVariableMap {
    db: Database;
    user: Record<string, unknown> & {
      id: string;
      name: string;
      email: string;
      role?: string;
      isSuperAdmin?: boolean;
      twoFactorEnabled?: boolean;
      mustChangePassword?: boolean;
      mustEnrollTwoFactor?: boolean;
    };
    session: {
      id: string;
      twoFactorVerified?: boolean | null;
      [key: string]: unknown;
    };
    adminPermissions: Set<string>;
    /** A scanner session whose staff member may see costs: its receipts update them, though it reads none. */
    scannerMovesCosts?: boolean;
    agentPrincipal: AgentPrincipal;
    /** A browser's storefront context token, sent by the storefront proxy (`X-Storefront-Context-Token`). */
    storefrontContextToken: string;
    /** The dashboard approval an agent's direct request redeemed (agent-access/confirm-gate.ts): its write is recorded with it. */
    agentApproval: { approvalId: string; approvedBy: string };
    /** What that request changes, for its audit row (agent-access/change-mark.ts). */
    agentChange: Record<string, string>;
    /** Set when a device's sign-in to an app let the request in (plugins/app-sign-in.ts): it opens the app's `external` admin routes only. */
    appSignIn: true;
    /** Set when an installed plugin calls an operation (plugins/admin-request.ts). */
    pluginPrincipal: PluginPrincipal;
    /**
     * Set by a stable route whose response carries a secret shown once (an
     * app's webhook signing secret): its Idempotency-Key record keeps no body,
     * and a repeat is refused instead of replaying the secret (routes/admin/idempotency.ts).
     */
    idempotencySecretResponse: true;
    /** The database calls of the request's own work (utils/request-writes.ts). */
    databaseCalls: DatabaseCalls;
    /** The digest of the request an Idempotency-Key record compares (routes/admin/idempotency.ts `idempotentRequestDigest`). */
    idempotentRequestDigest: string;
    /** The single global `Env` declared in apps/api/src/env.d.ts. */
    env: Env;
  }
}

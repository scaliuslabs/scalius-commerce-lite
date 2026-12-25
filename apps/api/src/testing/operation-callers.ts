// The callers of one operation (rules/apps/one-operation-per-command.md), each through the real worker: the
// dashboard's staff by the permissions they hold, an assistant whose owner approves, and an app by its scopes.
import { createAuth } from "@scalius/core/auth";
import { createSqliteD1Database } from "@scalius/database/testing/sqlite-d1";
import type { PluginScope } from "@scalius/shared/plugins/scopes";
import type { AgentPrincipal } from "../agent-access/types";
import { installAppCaller } from "../plugins/testing/app-caller";
import { createCapacityStore, STORE, type CapacityStore } from "./capacity-store";

export interface CallerAnswer {
  /** `200`, or `403 forbidden`. */
  outcome: string;
  data: unknown;
}
interface Request {
  method: string;
  /** Below `/api/v1/admin`, its query included. */
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

const GRANT = "agr_operationcaller00001";
const CREDENTIAL = "agc_operationcaller00001";

function answerOf(status: number, body: { data?: unknown; error?: { code?: string } }): CallerAnswer {
  return { outcome: `${status} ${body.error?.code ?? ""}`.trim(), data: body.data };
}

/** `state` is the test's own mocked agent principal (`resolveAgentPrincipalFromBearer`). */
export async function createOperationCallers(seed: string, state: { principal: AgentPrincipal | null }) {
  const store: CapacityStore = await createCapacityStore();
  await store.ownerCookie();
  store.sqlite.exec(seed);

  async function send({ method, path, body, headers = {} }: Request, caller: Record<string, string>): Promise<CallerAnswer> {
    const assistant = Boolean(caller.Authorization);
    const response = await store.worker.fetch(new Request(`${assistant ? STORE.api : STORE.dashboard}/api/v1/admin${path}`, {
      method,
      headers: { ...(assistant ? {} : { Origin: STORE.dashboard }), ...(body ? { "Content-Type": "application/json" } : {}), ...headers, ...caller },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    return answerOf(response.status, await response.json() as Parameters<typeof answerOf>[1]);
  }

  /** A staff member with a role of exactly these permissions: what they are answered. */
  async function staff(name: string, permissions: readonly string[]) {
    const email = `${name}@shop.test`;
    const { user } = await createAuth(await store.composed()).api.signUpEmail({ body: { email, password: STORE.ownerPassword, name } });
    store.sqlite.prepare("UPDATE user SET role = 'admin' WHERE id = ?").run(user.id);
    store.sqlite.prepare("INSERT INTO roles (id, name, display_name) VALUES (?, ?, ?)").run(`role_${name}`, name, name);
    for (const permission of permissions) {
      store.sqlite.prepare("INSERT INTO role_permissions (id, role_id, permission_id) SELECT ? || id, ?, id FROM permissions WHERE name = ?").run(`${name}_`, `role_${name}`, permission);
    }
    store.sqlite.prepare("INSERT INTO user_roles (id, user_id, role_id, created_at) VALUES (?, ?, ?, unixepoch())").run(`ur_${name}`, user.id, `role_${name}`);
    const signedIn = await store.worker.fetch(new Request(`${STORE.dashboard}/api/auth/sign-in/email`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: STORE.dashboard },
      body: JSON.stringify({ email, password: STORE.ownerPassword }),
    }));
    const Cookie = signedIn.headers.getSetCookie().find((value) => value.includes("session_token="))!.split(";")[0]!;
    return (request: Request) => send(request, { Cookie });
  }

  /** An assistant's credential with these permissions, whose owner has approved nothing yet. */
  function assistant(permissions: readonly string[]) {
    const { id: owner } = store.sqlite.prepare("SELECT id FROM user WHERE email = ?").get(STORE.ownerEmail) as { id: string };
    const until = Math.floor(Date.now() / 1000) + 3600;
    store.sqlite.prepare(`INSERT INTO agent_grants (id, kind, owner_user_id, resource, label, preset, permissions_json, risk_ceiling, authority_revision, status, expires_at)
      VALUES (?, 'pat', ?, 'dashboard', 'CI', 'custom', ?, 'security', 1, 'active', ?)`).run(GRANT, owner, JSON.stringify(permissions), until);
    store.sqlite.prepare(`INSERT INTO agent_credentials (id, grant_id, kind, token_hash, token_hint, expires_at) VALUES (?, ?, 'pat', ?, 'sc_pat_agc_caller', ?)`)
      .run(CREDENTIAL, GRANT, "h".repeat(64), until);
    state.principal = {
      kind: "agent", grantId: GRANT, credentialId: CREDENTIAL, ownerUserId: owner, isSuperAdmin: false, resource: "dashboard", grantKind: "pat",
      preset: "custom", permissions: new Set(permissions), riskCeiling: "security", authorityRevision: 1, expiresAt: new Date(until * 1000),
    } as never;
    return (request: Request) => send(request, { Authorization: `Bearer sc_pat_${CREDENTIAL}_${"A".repeat(43)}` });
  }

  const owner = async (request: Request) => send(request, { Cookie: await store.ownerCookie() });
  return { store, staff, assistant, owner, close: () => store.close() };
}

/** The operation called by an app holding these scopes, on a store of its own. */
export async function callAsApp(seed: string, scopes: PluginScope[], operation: string, input: { path?: object; query?: object; body?: unknown; idempotencyKey?: string }): Promise<CallerAnswer> {
  const store = createSqliteD1Database();
  try {
    store.sqlite.exec(seed);
    const call = await installAppCaller(store, "acme.caller", scopes);
    const answer = await call(operation, input) as { status: number; data?: unknown; error?: { code: string } };
    return answerOf(answer.status, answer);
  } finally {
    store.sqlite.close();
  }
}

/**
 * Proof that an address opens this store's dashboard, asked before the
 * Dashboard URL is changed to it: once saved, only that host serves the
 * dashboard and signs staff in, so a wrong one locks everybody out.
 *
 * The API sends a random challenge to `<address>/api/dashboard-proof` and
 * this Worker, reached there, answers it with the store's own key. It answers
 * on any host and below any path, because the address is not in use yet.
 */
import { hmacSha256Hex } from "@scalius/shared/hash";
import { checkOutboundUrl } from "@scalius/shared/outbound-url";
import { isLoopbackUrl, joinPlatformUrl } from "@scalius/shared/platform-config";
import { providerFetch } from "@scalius/core/integrations/provider-fetch";

const PROOF_PATH = "/api/dashboard-proof";
const CHALLENGE = /^[0-9a-f-]{36}$/;
/** Long enough for a cold store, short enough for a settings screen. */
const PROOF_TIMEOUT_MS = 5_000;

type ProofEnv = Pick<Env, "BETTER_AUTH_SECRET">;

const proofOf = (env: ProofEnv, challenge: string) => hmacSha256Hex(env.BETTER_AUTH_SECRET, `dashboard-address:${challenge}`);

/** The answer to a challenge, or null when the request is not one. */
export async function answerDashboardProof(request: Request, env: ProofEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const challenge = url.searchParams.get("challenge") ?? "";
  if (request.method !== "GET" || !url.pathname.endsWith(PROOF_PATH) || !CHALLENGE.test(challenge) || !env.BETTER_AUTH_SECRET) return null;
  return new Response(await proofOf(env, challenge), { headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
}

/** Whether `dashboardUrl` reaches this store. `requestUrl` is the address the save itself came in on. */
export async function dashboardAnswersAt(dashboardUrl: string, requestUrl: string, env: ProofEnv, signal: AbortSignal): Promise<boolean> {
  if (new URL(dashboardUrl).origin === new URL(requestUrl).origin) return true;
  // `pnpm dev`: the dashboard and the API are two ports of one machine.
  if (isLoopbackUrl(dashboardUrl)) return isLoopbackUrl(requestUrl);
  const target = checkOutboundUrl(joinPlatformUrl(dashboardUrl, PROOF_PATH));
  if (!target.ok || !env.BETTER_AUTH_SECRET) return false;
  const challenge = crypto.randomUUID();
  const url = new URL(target.url);
  url.searchParams.set("challenge", challenge);
  try {
    const response = await providerFetch(url, { redirect: "manual" }, { timeoutMs: PROOF_TIMEOUT_MS, signal, withinRequest: true });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    return (await response.text()) === await proofOf(env, challenge);
  } catch {
    return false;
  }
}

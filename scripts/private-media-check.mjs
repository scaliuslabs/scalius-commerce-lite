// The media bucket also holds private files (`private/`: purchased files,
// buyers' uploads, chat photos, app code), and its public address serves any
// object by its name. Only a firewall rule on that host keeps them in, so
// `pnpm ops:check` and a deploy's last step ask for a private path there: the
// rule answers 403. A 404 is the bucket itself answering: no rule. The bucket
// also opens `private%2Fname`, so the rule decodes the path before it compares.
import { randomUUID } from "node:crypto";

const TIMEOUT_MS = 10_000;

export function privateMediaRuleHint(host) {
  return `In Cloudflare, open the domain of ${host}, Security, and add a custom rule with the action Block: `
    + `(http.host eq "${host}" and starts_with(url_decode(http.request.uri.path), "/private/"))`;
}

/** Reads the store's media address from `platformUrl` and proves its private files are refused; throws otherwise. */
export async function checkPrivateMediaRefused(platformUrl, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, headers = {} } = {}) {
  const get = (url) => fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: { "Cache-Control": "no-cache", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const platform = await get(platformUrl);
  const payload = platform.ok ? await platform.json().catch(() => null) : null;
  if (payload?.success !== true) throw new Error(`Could not read the store's media address: GET ${platformUrl} returned ${platform.status}.`);
  const mediaUrl = String(payload.data?.mediaUrl ?? "").trim();
  if (!mediaUrl) return { status: "skipped", reason: "The store has no media address yet." };
  const { origin, host } = new URL(mediaUrl);
  if (origin === new URL(platformUrl).origin) return { status: "skipped", reason: "The API serves the media, and only `media/` files." };

  // A name nothing has, so no answer comes from a cache.
  const probe = `check-${randomUUID()}`;
  const url = `${origin}/private/${probe}`;
  for (const spelling of ["/private/", "/private%2F"]) {
    const { status } = await get(`${origin}${spelling}${probe}`);
    if (status !== 403) {
      throw new Error(`Private files can be read by anyone who knows their address: ${host} answered ${status} for a path under ${spelling}, not 403. ${privateMediaRuleHint(host)}`);
    }
  }
  // A host that refuses this script everywhere (a bot check) proves nothing about the rule.
  if ((await get(`${origin}/media/${probe}`)).status === 403) {
    throw new Error(`Could not tell whether private files are refused: ${host} answers 403 for public paths too. Run this from a network the host lets in.`);
  }
  return { url, statusCode: 403 };
}

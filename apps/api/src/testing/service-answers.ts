// The services a merchant connects, as they answer a key check: a `fetch` that
// takes every key, or refuses those of the named services in the words the
// real ones use (asked with a made-up key on 25 December 2026).

type Service = "stripe-secret" | "stripe-publishable" | "resend" | "meta" | "tiktok" | "smsnetbd" | "bdbulksms" | "bkash";

const REFUSALS: Record<Service, (url: URL) => Response> = {
  "stripe-secret": () => Response.json({ error: { type: "invalid_request_error", message: "Invalid API Key provided: abc" } }, { status: 401 }),
  "stripe-publishable": () => Response.json({ error: { type: "invalid_request_error", message: "Invalid API Key provided: pk_live_x" } }, { status: 401 }),
  resend: () => Response.json({ statusCode: 400, name: "validation_error", message: "API key is invalid" }, { status: 400 }),
  meta: () => Response.json({ error: { type: "OAuthException", code: 190, message: "Invalid OAuth access token - Cannot parse access token" } }, { status: 401 }),
  tiktok: () => Response.json({ code: 40105, message: "Access token is incorrect or has been revoked." }, { status: 401 }),
  smsnetbd: () => Response.json({ error: 405, msg: "Authorization required" }),
  bdbulksms: () => Response.json([{ status: "FAILED", statusmsg: "Invalid Token nonsense" }]),
  // A sign-in's refusal comes with a line break inside the text: not JSON. Any other call is refused for its token.
  bkash: (url) => !url.pathname.includes("/auth/") ? Response.json({ message: "Unauthorized" }, { status: 401 }) : new Response('{"statusCode": "9999", "statusMessage": "Invalid or unrecognized access credentials. Please make sure that you are using the correct access credentials issued by the Admin.\n"}'),
};

const ACCEPTS: Record<Service, (url: URL) => Response> = {
  "stripe-secret": () => Response.json({ object: "balance", available: [], livemode: false }),
  "stripe-publishable": () => Response.json({ error: { type: "invalid_request_error", code: "resource_missing", message: "No such payment_intent: 'pi_check'" } }, { status: 404 }),
  resend: () => Response.json({ object: "list", has_more: false, data: [{ name: "shop.test", status: "verified" }] }),
  meta: () => Response.json({ error: { type: "OAuthException", code: 100, message: "(#100) The parameter is required" } }, { status: 400 }),
  tiktok: () => Response.json({ code: 40002, message: "data: Field must not be empty." }),
  smsnetbd: () => Response.json({ error: 0, msg: "Success", data: { balance: "120.50" } }),
  bdbulksms: () => Response.json([{ action: "balance", response: "120.50" }]),
  bkash: (url) => Response.json(url.pathname.includes("/auth/")
    ? { statusCode: "0000", statusMessage: "Successful", id_token: "id", token_type: "Bearer", expires_in: 3600, refresh_token: "r" }
    : { internalCode: "INVALID_PAYMENT_ID_FOUND", externalCode: "9999", errorMessageEn: "System Error.", errorMessageBn: null }),
};

function serviceOf(url: URL): Service | null {
  if (url.hostname === "api.stripe.com") return url.pathname.startsWith("/v1/balance") ? "stripe-secret" : "stripe-publishable";
  if (url.hostname === "api.resend.com") return "resend";
  if (url.hostname === "graph.facebook.com") return "meta";
  if (url.hostname === "business-api.tiktok.com") return "tiktok";
  if (url.hostname === "api.sms.net.bd") return "smsnetbd";
  if (url.hostname === "api.bdbulksms.net") return "bdbulksms";
  return url.hostname.endsWith(".bka.sh") ? "bkash" : null;
}

/** `refuse`: the services that do not know their key; `silent`: those that do not answer. `asked` lists every call. */
export function serviceAnswers({ refuse = [], silent = [] }: { refuse?: readonly Service[]; silent?: readonly Service[] } = {}) {
  const asked: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const service = serviceOf(url);
    if (!service) throw new Error(`Unexpected call to ${url.hostname}`);
    asked.push(`${init?.method ?? "GET"} ${url.hostname}${url.pathname}`);
    if (silent.includes(service)) throw new TypeError("fetch failed");
    return (refuse.includes(service) ? REFUSALS : ACCEPTS)[service](url);
  };
  return { fetch, asked };
}

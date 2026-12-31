// Model calls for the Scalius chat extension (apps/chrome-extension).
//
// The extension runs the chat loop itself: it lists the dashboard MCP tools,
// asks a model which to call, and calls them on the MCP endpoint with the
// staff member's own token, so every permission, dry run and approval holds
// as for any other agent. This route is the one thing the extension cannot do
// alone: it adds the store's OpenRouter key, which never leaves the Worker.
// It is a child of the dashboard MCP resource, so the same OAuth token (same
// audience) reaches it, and only for an active grant the extension itself
// signed in for: the merchant pays for each answer, so no other agent or
// access key may ask for one.
//
// The key is a secret setting of the app that turned the chat on
// (`admin.storeChat`, plugins/store-chat.ts): no such app, no chat.

import { providerFetch } from "@scalius/core/integrations/provider-fetch";
import { agentNoStoreResponse, agentRateLimitedResponse } from "./limits";
import { isWithinRateLimit } from "../utils/rate-limit";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
/** Until the model starts answering; the stream after that lasts while the extension listens. */
const MODEL_FIRST_BYTE_TIMEOUT_MS = 30_000;

/** Models staff may pick, all with tool calling. The first is the default. */
export const AGENT_CHAT_MODELS = Object.freeze([
  { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5" },
  { id: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { id: "google/gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { id: "deepseek/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash" },
] as const);

export const AGENT_CHAT_MAX_MESSAGES = 200;
const AGENT_CHAT_MAX_TOOLS = 64;
export const AGENT_CHAT_MAX_OUTPUT_TOKENS = 8192;

const ROLES = new Set(["system", "user", "assistant", "tool"]);

type AgentChatRequest = {
  model: string;
  messages: unknown[];
  tools?: unknown[];
  tool_choice?: unknown;
  max_tokens: number;
  temperature?: number;
  stream: boolean;
};

export type AgentChatParse =
  | { ok: true; value: AgentChatRequest }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const areMessages = (value: unknown): value is Record<string, unknown>[] =>
  Array.isArray(value) && value.every((message) => isRecord(message) && typeof message.role === "string" && ROLES.has(message.role));

/**
 * Only the fields the loop needs reach OpenRouter: no provider routing, no
 * plugins (web search), no other model than the list allows.
 */
export function parseAgentChatRequest(body: unknown): AgentChatParse {
  if (!isRecord(body)) return { ok: false, error: "The body must be a JSON object" };
  const model = body.model ?? AGENT_CHAT_MODELS[0].id;
  if (typeof model !== "string" || !AGENT_CHAT_MODELS.some((entry) => entry.id === model)) {
    return { ok: false, error: "The model is not offered" };
  }
  const { messages, tools } = body;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > AGENT_CHAT_MAX_MESSAGES) {
    return { ok: false, error: `messages must hold 1 to ${AGENT_CHAT_MAX_MESSAGES} messages` };
  }
  if (!areMessages(messages)) {
    return { ok: false, error: "Every message needs a role of system, user, assistant or tool" };
  }
  if (tools !== undefined && (!Array.isArray(tools) || tools.length > AGENT_CHAT_MAX_TOOLS
    || !tools.every((tool) => isRecord(tool) && tool.type === "function" && isRecord(tool.function)))) {
    return { ok: false, error: `tools must be at most ${AGENT_CHAT_MAX_TOOLS} function tools` };
  }
  const requested = body.max_tokens;
  const maxTokens = typeof requested === "number" && Number.isInteger(requested) && requested > 0
    ? Math.min(requested, AGENT_CHAT_MAX_OUTPUT_TOKENS)
    : AGENT_CHAT_MAX_OUTPUT_TOKENS;
  const temperature = typeof body.temperature === "number" && body.temperature >= 0 && body.temperature <= 2
    ? body.temperature
    : undefined;
  return {
    ok: true,
    value: {
      model,
      messages,
      ...(tools ? { tools } : {}),
      ...(tools && body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
      max_tokens: maxTokens,
      ...(temperature !== undefined ? { temperature } : {}),
      stream: body.stream === true,
    },
  };
}

export type AgentChatDeps = {
  /** The grant is still active (revoked, expired and paused grants are not). */
  isGrantActive: () => Promise<boolean>;
  /** The extension's own sign-in made the grant (principal.ts, `isChatExtensionGrant`). */
  isExtensionGrant: () => Promise<boolean>;
  /** The key of the app that turned the chat on, or null. Read once the grant is known to be active. */
  openrouterKey: () => Promise<string | null>;
  /** Tests inject the provider; production uses the global fetch. */
  fetch?: typeof fetch;
};

/**
 * GET: the models on offer. POST: one model call, streamed back as
 * OpenRouter sends it (Server-Sent Events when `stream` is true).
 */
export async function handleAgentChat(
  request: Request,
  env: Env,
  grantId: string,
  deps: AgentChatDeps,
): Promise<Response> {
  if (!(await deps.isGrantActive())) return agentNoStoreResponse("Unauthorized", { status: 401 });
  if (!(await deps.isExtensionGrant())) {
    return agentNoStoreResponse("Only the Scalius chat extension may use the store's chat", { status: 403 });
  }
  const key = await deps.openrouterKey();
  if (!key) return agentNoStoreResponse("Chat is not configured for this store", { status: 503 });

  if (request.method === "GET") {
    return agentNoStoreResponse(JSON.stringify({ models: AGENT_CHAT_MODELS, defaultModel: AGENT_CHAT_MODELS[0].id }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  let allowed: boolean;
  try {
    allowed = await isWithinRateLimit(env, "RL_STANDARD", "agent-chat", grantId);
  } catch {
    return agentNoStoreResponse("Chat is temporarily unavailable", { status: 503 });
  }
  if (!allowed) return agentRateLimitedResponse();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return agentNoStoreResponse("The body must be JSON", { status: 400 });
  }
  const parsed = parseAgentChatRequest(body);
  if (!parsed.ok) {
    return agentNoStoreResponse(JSON.stringify({ error: parsed.error }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  let upstream: Response;
  try {
    upstream = await providerFetch(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-Title": "Scalius Commerce",
      },
      body: JSON.stringify(parsed.value),
    }, {
      timeoutMs: MODEL_FIRST_BYTE_TIMEOUT_MS,
      withinRequest: true,
      deadlineUntilHeaders: true,
      signal: request.signal,
      ...(deps.fetch ? { fetcher: deps.fetch } : {}),
    });
  } catch {
    return agentNoStoreResponse("The model provider could not be reached", { status: 502 });
  }
  // OpenRouter's own error bodies ({"error": {...}}) pass through: they never
  // carry the key, and they say what to fix (credits, context length).
  return agentNoStoreResponse(upstream.body, {
    status: upstream.ok ? 200 : upstream.status >= 500 ? 502 : upstream.status,
    headers: { "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" },
  });
}

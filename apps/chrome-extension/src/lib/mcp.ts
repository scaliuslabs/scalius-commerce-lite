// The store's dashboard MCP server over Streamable HTTP, with the staff
// member's token. A 401 asks the background worker for a refreshed token and
// the transport retries once.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MCP_PATH, requestAccessToken } from "./auth";
import { isArtifactLink, toolResultText, type McpTool, type ToolLink, type ToolOutcome } from "./agent";

export type McpSession = {
  tools: McpTool[];
  instructions?: string;
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolOutcome>;
  close(): Promise<void>;
};

export async function openMcpSession(apiOrigin: string): Promise<McpSession> {
  const transport = new StreamableHTTPClientTransport(new URL(`${apiOrigin}${MCP_PATH}`), {
    authProvider: {
      token: () => requestAccessToken(apiOrigin),
      onUnauthorized: async () => {
        await requestAccessToken(apiOrigin, true);
      },
    },
  });
  const client = new Client({ name: "scalius-chat-extension", version: chrome.runtime.getManifest().version });
  await client.connect(transport);
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema as Record<string, unknown>,
    })));
    cursor = page.nextCursor;
  } while (cursor);
  return {
    tools,
    instructions: client.getInstructions(),
    async callTool(name, args, signal) {
      return toolResultText(await client.callTool({ name, arguments: args }, { signal }));
    },
    close: () => client.close(),
  };
}

/**
 * A call under the connection's own address, with its token; a 401 refreshes
 * the token and retries once. The token is the only identity it carries: a
 * dashboard signed in in this browser shares the API's host, and its cookie
 * stays out.
 */
async function storeFetch(apiOrigin: string, path: string, init: RequestInit): Promise<Response> {
  const send = async (force: boolean) => fetch(`${apiOrigin}${path}`, {
    ...init,
    credentials: "omit",
    headers: { ...init.headers as Record<string, string> | undefined, Authorization: `Bearer ${await requestAccessToken(apiOrigin, force)}` },
  });
  const first = await send(false);
  return first.status === 401 ? send(true) : first;
}

/** One model call through the store's chat route. */
export function callModel(apiOrigin: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return storeFetch(apiOrigin, `${MCP_PATH}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

/** The raw bytes of one part of a started upload; a tool call carries none. */
export function sendUploadPart(apiOrigin: string, sessionId: string, part: number, bytes: Blob, signal: AbortSignal): Promise<Response> {
  return storeFetch(apiOrigin, `${MCP_PATH}/uploads/${encodeURIComponent(sessionId)}/parts/${part}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes,
    signal,
  });
}

/** A one-use file a tool made, fetched with the token its link needs. */
export async function fetchArtifact(apiOrigin: string, link: ToolLink, signal?: AbortSignal): Promise<Blob> {
  if (!isArtifactLink(apiOrigin, link.uri)) throw new Error("This is not a file of this store.");
  const response = await fetch(link.uri, { headers: { Authorization: `Bearer ${await requestAccessToken(apiOrigin)}` }, signal });
  if (!response.ok) throw new Error("This file expired or was already downloaded. Ask for it again.");
  return response.blob();
}

/** Saves a file as a Chrome download. */
export function saveAsDownload(name: string, content: Blob): void {
  const url = URL.createObjectURL(content);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export type ModelChoice = { id: string; label: string };

export async function listModels(apiOrigin: string): Promise<{ models: ModelChoice[]; defaultModel: string }> {
  const response = await fetch(`${apiOrigin}${MCP_PATH}/chat`, {
    headers: { Authorization: `Bearer ${await requestAccessToken(apiOrigin)}`, Accept: "application/json" },
  });
  if (response.status === 503) throw new Error("Chat is not set up for this store yet: add an OpenRouter API key in the settings of its chat app (Apps, AI assistant).");
  if (!response.ok) throw new Error(`The store refused the chat (HTTP ${response.status}).`);
  return response.json() as Promise<{ models: ModelChoice[]; defaultModel: string }>;
}

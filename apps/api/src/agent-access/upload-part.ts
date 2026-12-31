// A photo or video chunk from an app that signed in with OAuth (the chat
// extension). Its token holds for the dashboard MCP resource only, never the
// admin routes, and a tool call carries no raw bytes: this child of the MCP
// resource takes the bytes and runs dashboard.media.upload_part with them, so
// the grant's permissions, rate limit and audit apply as to any tool call.
// Starting and finishing the upload are ordinary tool calls.

import { AGENT_OPERATIONS_BY_ID } from "../generated/agent-operations.gen";
import type { AgentPrincipal } from "./types";
import { AgentDispatchError, dispatchAgentOperation } from "./dispatch";
import { agentNoStoreResponse } from "./limits";
import type { AgentUploadPartPath } from "./paths";

function answer(status: number, body: unknown): Response {
  return agentNoStoreResponse(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export async function handleAgentUploadPart(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  principal: AgentPrincipal | null,
  part: AgentUploadPartPath,
): Promise<Response> {
  if (!principal) return agentNoStoreResponse("Unauthorized", { status: 401 });
  const mediaType = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/octet-stream") {
    return answer(415, { success: false, error: { code: "unsupported_media_type", message: "Send the part as application/octet-stream" } });
  }
  try {
    const result = await dispatchAgentOperation({
      operation: AGENT_OPERATIONS_BY_ID["dashboard.media.upload_part"]!,
      input: { path: { id: part.id, partNumber: part.partNumber } },
      bytes: new Uint8Array(await request.arrayBuffer()),
      principal,
      env,
      ctx,
    });
    return answer(result.status, result.data);
  } catch (error) {
    if (!(error instanceof AgentDispatchError)) throw error;
    return answer(error.status, { success: false, error: { code: error.code, message: error.message } });
  }
}

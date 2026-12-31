import { WorkerEntrypoint } from "cloudflare:workers";
import { createMcpHandler, hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import type { AgentOAuthProps, AgentResource } from "../types";
import { DASHBOARD_CHAT_PATH, getMcpPath, getMcpUploadPartPath } from "../paths";
import { handleAgentChat } from "../chat";
import { handleAgentUploadPart } from "../upload-part";
import { isAgentOAuthPropsForResource } from "./auth";
import { createAgentMcpServerForRequest, peekMcpMethod } from "./server";
import { loadAgentAccessBackend } from "../backend";
import { withAgentDispatchPrincipal } from "../dispatch-context";
import {
  currentMcpTrace,
  finishMcpTrace,
  mcpTraceMode,
  requestW3cTraceId,
  runWithMcpTrace,
  startMcpTrace,
  tracePhase,
  withServerTiming,
} from "./trace";

const ARTIFACT_CHILD_PATTERN = /^\/api\/v1\/mcp\/(dashboard|storefront)\/artifacts\/(aah_[A-Za-z0-9_-]{20})$/;

export abstract class AgentMcpHandler extends WorkerEntrypoint<Env, AgentOAuthProps> {
  abstract readonly surface: AgentResource;

  async fetch(request: Request): Promise<Response> {
    const route = getMcpPath(this.surface);
    const configuredOrigin = this.env.PUBLIC_API_BASE_URL?.trim();
    if (!configuredOrigin) {
      return new Response("Agent access is not configured", {
        status: 503,
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    let canonicalHostname: string;
    try {
      const canonical = new URL(configuredOrigin);
      if (canonical.protocol !== "https:" && canonical.hostname !== "localhost") throw new Error();
      canonicalHostname = canonical.hostname;
    } catch {
      return new Response("Agent access is not configured", {
        status: 503,
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    if (
      !isAgentOAuthPropsForResource(this.ctx.props, this.surface, configuredOrigin)
    ) {
      return new Response("Unauthorized", {
        status: 401,
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    if (this.surface === "dashboard" && new URL(request.url).pathname === DASHBOARD_CHAT_PATH) {
      const props = this.ctx.props;
      return handleAgentChat(request, this.env, props.grantId, {
        openrouterKey: async () => (await import("../../plugins/store-chat")).readStoreChatKey(this.env),
        isGrantActive: async () => {
          const backend = await loadAgentAccessBackend();
          return (await backend.resolvePrincipal(
            { grantId: props.grantId, credentialId: props.credentialId, resource: props.resource },
            this.env,
          )) !== null;
        },
        isExtensionGrant: async () =>
          (await import("../principal")).isChatExtensionGrant((await import("@scalius/database/client")).getDb(this.env), props.grantId),
      });
    }
    const uploadPart = this.surface === "dashboard" ? getMcpUploadPartPath(new URL(request.url).pathname) : null;
    if (uploadPart) {
      const { grantId, credentialId, resource } = this.ctx.props;
      const principal = await (await loadAgentAccessBackend()).resolvePrincipal({ grantId, credentialId, resource }, this.env);
      return handleAgentUploadPart(request, this.env, this.ctx, principal, uploadPart);
    }
    const artifactMatch = new URL(request.url).pathname.match(ARTIFACT_CHILD_PATTERN);
    if (artifactMatch) {
      if (request.method !== "GET" || artifactMatch[1] !== this.surface) {
        return new Response("Not Found", {
          status: 404,
          headers: { "Cache-Control": "private, no-store" },
        });
      }
      const backend = await loadAgentAccessBackend();
      const principal = await backend.resolvePrincipal({
        grantId: this.ctx.props.grantId,
        credentialId: this.ctx.props.credentialId,
        resource: this.ctx.props.resource,
      }, this.env);
      if (!principal) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "Cache-Control": "private, no-store" },
        });
      }
      const canonical = new URL(configuredOrigin).origin;
      const internalRequest = new Request(
        `${canonical}/api/v1/agent-artifacts/${artifactMatch[2]}`,
        { method: "GET", headers: { "X-Request-ID": crypto.randomUUID() } },
      );
      const { fetchRuntimeApiApp } = await import("../../runtime/fetch-runtime-app");
      return fetchRuntimeApiApp(
        internalRequest,
        withAgentDispatchPrincipal(this.env, principal),
        this.ctx,
      );
    }
    if (new URL(request.url).pathname !== route) {
      return new Response("Not Found", {
        status: 404,
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    // Every request is traced (mcp/trace.ts): local development records each
    // phase with its arguments and response; a deployed store records numbers
    // only (phase groups, one Analytics Engine data point per tool call).
    const trace = startMcpTrace(this.surface, {
      mode: mcpTraceMode(this.env),
      metrics: this.env.AGENT_METRICS,
      w3cTraceId: await requestW3cTraceId(request),
      store: canonicalHostname,
    });
    return runWithMcpTrace(trace, async () => {
      // Until the SDK returns its Response: the whole request for a JSON
      // answer, only the headers for a stream (the tool then runs on).
      const response = await tracePhase("http.respond", () => this.handleMcp(request, canonicalHostname));
      // A tool call closes the trace with its result (traceTool); a streamed
      // answer may still be running, so only a finished JSON answer is closed
      // here, and only it carries Server-Timing.
      if (!response.headers.get("Content-Type")?.includes("text/event-stream")) finishMcpTrace(undefined, response.status);
      return withServerTiming(response, trace);
    });
  }

  private async handleMcp(request: Request, canonicalHostname: string): Promise<Response> {
    // runtime.ts already answered OPTIONS, refused every method but POST,
    // checked the Origin and the URL's origin, and the OAuth provider adds the
    // CORS headers; the Host header is checked here as the SDK leaves it to us.
    const rejected = hostHeaderValidationResponse(request, [canonicalHostname]);
    if (rejected) return rejected;
    // The factory builds a fresh McpServer for this request, bound to its
    // Env, ExecutionContext and verified props (ctx.props); only a handshake
    // (initialize, server/discover) reads the store context. The SDK serves
    // 2026-07-28 requests and answers 2025-era ones statelessly (no
    // Mcp-Session-Id is issued; GET and DELETE never reach here).
    const method = await peekMcpMethod(request);
    const trace = currentMcpTrace();
    if (trace) trace.method = method;
    const handler = createMcpHandler(() =>
      tracePhase("server.create", () => createAgentMcpServerForRequest({ surface: this.surface, env: this.env, ctx: this.ctx }, method)),
    );
    return handler.fetch(request);
  }
}

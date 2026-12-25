import { getDb } from "@scalius/database/client";
import type {
  AgentArtifactOutput,
  AgentOperationManifestEntry,
} from "../openapi/agent-operation-manifest";
import {
  AGENT_ARTIFACT_KEY_PREFIX,
  createAgentArtifact,
  deleteAgentArtifactRecords,
  expireAgentArtifactHandles,
  listAgentArtifactCleanupCandidates,
  sealAgentArtifact,
} from "./artifacts";
import { sha256Hex } from "@scalius/shared/hash";
import { AgentDispatchError } from "./dispatch-error";
/**
 * The buyer-text label (`mcp/untrusted.ts` UNTRUSTED_LABEL), kept here so the
 * admin routes that import this module never load the operation manifest
 * that module reads (generated-payload-boundaries.test.ts).
 */
export const ARTIFACT_UNTRUSTED_LABEL = "untrusted";
const UNTRUSTED_LABEL = ARTIFACT_UNTRUSTED_LABEL;
import type { AgentPrincipal } from "./types";

const ARTIFACT_ID_PATTERN = /^aah_[A-Za-z0-9_-]{20}$/;
const SAFE_FILENAME_PATTERN = /^[\x20-\x7E]{1,160}$/;
const ARTIFACT_CLEANUP_PAGE_SIZE = 100;
const ARTIFACT_CLEANUP_MAX_CANDIDATES = 2_000;

function hasUnsafeFilenameCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return character === "/" || character === "\\" || code < 32 || code === 127;
  });
}

export class AgentArtifactDeliveryError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "AgentArtifactDeliveryError";
  }
}

export interface AgentArtifactResult {
  artifactId: string;
  uri: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  expiresInSeconds: 300;
  /**
   * The file's text, when its operation opts in (`inlineMaxBytes`) and it is
   * that small; `{"untrusted": ...}` when it was asked for (`inlineOnRequest`)
   * and may name buyers.
   */
  text?: string | { [UNTRUSTED_LABEL]: string };
  /** Why a text asked for inline is not in the result (too large, not text): download it instead. */
  inlineNote?: string;
}

export interface StageAgentArtifactOptions {
  /** The read asked for the file's text in the result (`inline: true`). */
  inline?: boolean;
}

/** The route's word that an inline-on-request file holds no buyer text; anything else is labelled untrusted. */
const ARTIFACT_BUYER_TEXT_HEADER = "X-Artifact-Buyer-Text";

function parseArtifactMediaType(value: string | null): string {
  return value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function parseArtifactFilename(
  header: string | null,
  expectedDisposition: AgentArtifactOutput["disposition"],
): string {
  if (!header) {
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_response",
      "Artifact response is missing Content-Disposition",
      502,
    );
  }
  const [rawDisposition, ...parameters] = header.split(";");
  if (rawDisposition?.trim().toLowerCase() !== expectedDisposition) {
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_response",
      "Artifact response disposition does not match its contract",
      502,
    );
  }
  const filenameParameter = parameters.find((parameter) =>
    /^\s*filename\s*=/i.test(parameter)
  );
  let filename = filenameParameter?.replace(/^\s*filename\s*=\s*/i, "").trim() ?? "";
  if (filename.startsWith('"') && filename.endsWith('"')) {
    filename = filename.slice(1, -1);
  }
  if (
    !SAFE_FILENAME_PATTERN.test(filename) ||
    hasUnsafeFilenameCharacter(filename) ||
    filename.includes('"')
  ) {
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_response",
      "Artifact response filename is invalid",
      502,
    );
  }
  return filename;
}

function inlineArtifactText(
  policy: AgentArtifactOutput,
  bytes: ArrayBuffer,
  response: Response,
  requested: boolean,
): Pick<AgentArtifactResult, "text" | "inlineNote"> {
  if (policy.inlineMaxBytes === undefined) return {};
  // An inline-on-request file stays link-only unless the read asked for it.
  if (policy.inlineOnRequest && !requested) return {};
  const asked = policy.inlineOnRequest === true;
  if (bytes.byteLength > policy.inlineMaxBytes) {
    return asked
      ? { inlineNote: `too large to inline: ${bytes.byteLength} bytes (at most ${policy.inlineMaxBytes}); download it from the link` }
      : {};
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Not valid UTF-8: the link alone carries it.
    return asked ? { inlineNote: "not UTF-8 text, so not inlined; download it from the link" } : {};
  }
  if (!asked) return { text };
  // Buyer names and phones (a customer report) reach the agent labelled as data.
  return response.headers.get(ARTIFACT_BUYER_TEXT_HEADER)?.trim().toLowerCase() === "false"
    ? { text }
    : { text: { [UNTRUSTED_LABEL]: text } };
}

async function stageAgentArtifactInternal(
  operation: AgentOperationManifestEntry,
  response: Response,
  principal: AgentPrincipal,
  env: Env,
  options: StageAgentArtifactOptions,
): Promise<AgentArtifactResult> {
  const policy = operation.artifactOutput;
  if (
    !policy ||
    policy.delivery !== "authenticated-handle" ||
    operation.exposure !== "execute" ||
    operation.batch !== "forbidden" ||
    operation.sensitiveOutput ||
    operation.oneTimeSecretOutput
  ) {
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_policy",
      "Operation artifact policy is invalid",
      500,
    );
  }
  const mediaType = parseArtifactMediaType(response.headers.get("Content-Type"));
  if (!policy.mediaTypes.includes(mediaType)) {
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_response",
      "Artifact response media type does not match its contract",
      502,
    );
  }
  const filename = parseArtifactFilename(
    response.headers.get("Content-Disposition"),
    policy.disposition,
  );
  const declaredLength = response.headers.get("Content-Length");
  if (declaredLength !== null) {
    const value = Number(declaredLength);
    if (!Number.isSafeInteger(value) || value < 1 || value > policy.maxArtifactBytes) {
      throw new AgentArtifactDeliveryError(
        "invalid_artifact_response",
        "Artifact response length is invalid",
        502,
      );
    }
  }
  const r2Key = `${AGENT_ARTIFACT_KEY_PREFIX}${principal.grantId}/${crypto.randomUUID()}`;
  if (!response.body) {
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_response",
      "Artifact response is empty",
      502,
    );
  }
  let total = 0;
  const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > policy.maxArtifactBytes) {
        controller.error(new AgentArtifactDeliveryError(
          "artifact_too_large",
          "Artifact exceeds its declared size limit",
          502,
        ));
        return;
      }
      controller.enqueue(chunk);
    },
  }));
  let bytes: ArrayBuffer;
  try {
    bytes = await new Response(bounded).arrayBuffer();
  } catch (error) {
    if (error instanceof AgentArtifactDeliveryError) throw error;
    throw new AgentArtifactDeliveryError(
      "artifact_read_failed",
      "Artifact generation is temporarily unavailable",
      502,
    );
  }
  if (bytes.byteLength < 1 || bytes.byteLength !== total) {
    try {
      await env.BUCKET.delete(r2Key);
    } catch {
      // Best-effort cleanup of an invalid generated artifact.
    }
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_response",
      "Artifact response length is invalid",
      502,
    );
  }
  if (declaredLength !== null && bytes.byteLength !== Number(declaredLength)) {
    try {
      await env.BUCKET.delete(r2Key);
    } catch {
      // Best-effort cleanup of a truncated or overlong generated artifact.
    }
    throw new AgentArtifactDeliveryError(
      "invalid_artifact_response",
      "Artifact response length does not match Content-Length",
      502,
    );
  }
  const sha256 = await sha256Hex(bytes);
  try {
    // The sealed private object is never served directly. The relational handle
    // is the authority for response type, filename, digest, size, and expiry,
    // so avoid duplicating untrusted response metadata into R2 object metadata.
    await env.BUCKET.put(r2Key, await sealAgentArtifact(env, r2Key, bytes));
  } catch {
    try {
      await env.BUCKET.delete(r2Key);
    } catch {
      // Best-effort cleanup of a failed or partial write.
    }
    throw new AgentArtifactDeliveryError(
      "artifact_storage_failed",
      "Artifact storage is temporarily unavailable",
      502,
    );
  }
  try {
    const handle = await createAgentArtifact(getDb(env), {
      grantId: principal.grantId,
      credentialId: principal.credentialId,
      resource: principal.resource,
      operationId: operation.operationId,
      mediaType,
      filename,
      sizeBytes: bytes.byteLength,
      sha256,
      r2Key,
    }, env);
    if (!ARTIFACT_ID_PATTERN.test(handle.artifactId)) {
      throw new Error("Artifact service returned an invalid handle");
    }
    return {
      artifactId: handle.artifactId,
      uri: `${new URL(handle.downloadUrl).origin}/api/v1/mcp/${principal.resource}/artifacts/${handle.artifactId}`,
      filename,
      mediaType,
      sizeBytes: bytes.byteLength,
      sha256,
      expiresInSeconds: 300,
      ...inlineArtifactText(policy, bytes, response, options.inline === true),
    };
  } catch (error) {
    try {
      await env.BUCKET.delete(r2Key);
    } catch {
      // An unreferenced object contains only generated artifact bytes and is
      // unreachable. Bucket lifecycle cleanup remains a secondary safety net.
    }
    // A connection revoked while its call ran is refused as inactive, not as a storage fault.
    if (error instanceof AgentArtifactDeliveryError || error instanceof AgentDispatchError) throw error;
    throw new AgentArtifactDeliveryError(
      "artifact_handle_failed",
      "Artifact handle creation is temporarily unavailable",
      502,
    );
  }
}

export async function stageAgentArtifact(
  operation: AgentOperationManifestEntry,
  response: Response,
  principal: AgentPrincipal,
  env: Env,
  options: StageAgentArtifactOptions = {},
): Promise<AgentArtifactResult> {
  try {
    return await stageAgentArtifactInternal(operation, response, principal, env, options);
  } catch (error) {
    if (error instanceof AgentArtifactDeliveryError || error instanceof AgentDispatchError) throw error;
    throw new AgentArtifactDeliveryError(
      "artifact_staging_failed",
      "Artifact staging is temporarily unavailable",
      502,
    );
  }
}

/**
 * Best-effort sequential deletion of private artifact objects. Returns the
 * handle IDs whose objects are gone so callers can remove relational rows
 * only for those, and the number of objects that could not be deleted. One
 * unavailable object never stops later deletions.
 */
export async function deleteAgentArtifactObjects(
  env: Pick<Env, "BUCKET">,
  candidates: ReadonlyArray<{ id: string; r2Key: string }>,
): Promise<{ deletedIds: string[]; failed: number }> {
  const deletedIds: string[] = [];
  let failed = 0;
  for (const candidate of candidates) {
    try {
      await env.BUCKET.delete(candidate.r2Key);
      deletedIds.push(candidate.id);
    } catch {
      failed += 1;
    }
  }
  return { deletedIds, failed };
}

export async function purgeExpiredAgentArtifacts(env: Env): Promise<void> {
  const db = getDb(env);
  await expireAgentArtifactHandles(db);
  let attempted = 0;
  let cursor: { expiresAt: Date; id: string } | undefined;
  while (attempted < ARTIFACT_CLEANUP_MAX_CANDIDATES) {
    const page = await listAgentArtifactCleanupCandidates(
      db,
      {
        limit: Math.min(
          ARTIFACT_CLEANUP_PAGE_SIZE,
          ARTIFACT_CLEANUP_MAX_CANDIDATES - attempted,
        ),
        ...(cursor ? { after: cursor } : {}),
      },
    );
    if (page.length === 0) break;
    attempted += page.length;
    const last = page[page.length - 1];
    if (last) cursor = { expiresAt: last.expiresAt, id: last.id };
    // Relational authority is removed only after the object is gone. A
    // failed R2 delete leaves the row for the next scheduled retry.
    const { deletedIds: objectDeletedIds } = await deleteAgentArtifactObjects(env, page);
    for (let offset = 0; offset < objectDeletedIds.length; offset += 90) {
      await deleteAgentArtifactRecords(db, objectDeletedIds.slice(offset, offset + 90));
    }
    if (page.length < ARTIFACT_CLEANUP_PAGE_SIZE) break;
  }
}

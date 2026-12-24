import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENT_OPERATION_MANIFEST_LOADER_SOURCE,
  AGENT_OPERATION_POLICY_LOADER_SOURCE,
  buildAgentComponentSchemas,
  buildAgentOperationManifest,
  renderAgentOperationManifestModule,
  renderAgentOperationPolicyModule,
  type AgentOperationManifestEntry,
  type AgentOperationOpenApiDocument,
  type AgentOperationRbac,
} from "./agent-operation-manifest";
import {
  assertAgentWorkflowExtension,
  buildAgentWorkflowCatalog,
} from "../agent-access/workflows";

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const apiSourceDirectory = resolve(currentDirectory, "..");
// The large payloads are Text modules (strings workerd does not compile at
// isolate start); each has a small generated loader beside it.
export const AGENT_OPERATION_MANIFEST_PATH = resolve(
  apiSourceDirectory,
  "generated/agent-operations.gen.txt",
);
export const AGENT_OPERATION_MANIFEST_LOADER_PATH = resolve(
  apiSourceDirectory,
  "generated/agent-operations.gen.ts",
);
export const AGENT_OPERATION_POLICY_PATH = resolve(
  apiSourceDirectory,
  "generated/agent-operation-policies.gen.txt",
);
export const AGENT_OPERATION_POLICY_LOADER_PATH = resolve(
  apiSourceDirectory,
  "generated/agent-operation-policies.gen.ts",
);
export const OPENAPI_CONTRACT_TEXT_PATH = resolve(
  apiSourceDirectory,
  "generated/openapi-contract.gen.txt",
);
export const OPENAPI_CONTRACT_MODULE_PATH = resolve(
  apiSourceDirectory,
  "generated/openapi-contract.gen.ts",
);
export const WORKFLOW_RESOLVER_CORE_SOURCE_PATH = resolve(
  apiSourceDirectory,
  "agent-access/workflows/resolver-core.ts",
);
export const CLI_WORKFLOW_RESOLVER_CORE_PATH = resolve(
  apiSourceDirectory,
  "../../../packages/cli/src/generated/workflow-resolver-core.gen.ts",
);
// The published CLI carries no workspace dependency, so it gets a verbatim copy
// of the rendition ladder: the API accepts renditions only at the widths
// `mediaVariantWidths()` derives, and the CLI encodes them locally.
export const MEDIA_VARIANTS_SOURCE_PATH = resolve(
  apiSourceDirectory,
  "../../../packages/shared/src/media-variants.ts",
);
export const CLI_MEDIA_VARIANTS_PATH = resolve(
  apiSourceDirectory,
  "../../../packages/cli/src/generated/media-variants.gen.ts",
);
/** The permission table core's resolver asks: every route's own `permission`, by path. */
export const ROUTE_PERMISSIONS_PATH = resolve(
  apiSourceDirectory,
  "../../../packages/core/src/auth/rbac/route-permissions/routes.gen.ts",
);
const CLI_MEDIA_VARIANTS_HEADER =
  "// Generated from packages/shared/src/media-variants.ts.\n// Do not edit by hand.\n\n";
const CLI_WORKFLOW_RESOLVER_HEADER =
  "// Generated from apps/api/src/agent-access/workflows/resolver-core.ts.\n// Do not edit by hand.\n\n";

const GENERIC_PENDING_REASON_PATTERNS = [
  /\bpending\b.*\b(?:parity|review|classification|authority)\b/i,
  /\b(?:parity|review|classification|authority)\b.*\bpending\b/i,
  /\b(?:unreviewed|not yet reviewed|awaiting review)\b/i,
  /\brequires explicit reviewed agent metadata before exposure\b/i,
] as const;

export function assertNoGenericPendingAgentOperations(
  manifest: readonly AgentOperationManifestEntry[],
): void {
  const pending = manifest.filter((operation) =>
    operation.exposure === "excluded" &&
    GENERIC_PENDING_REASON_PATTERNS.some((pattern) =>
      pattern.test(operation.exclusionReason ?? ""),
    )
  );
  if (pending.length > 0) {
    throw new Error(
      `Agent operation manifest has ${pending.length} generic pending classifications: ${pending
        .map((operation) => operation.operationId)
        .sort()
        .join(", ")}.`,
    );
  }
}

/** The full manifest (schemas, prose, workflows) and its small policy index. */
export function generateAgentOperationSources(
  document: AgentOperationOpenApiDocument,
): { manifest: string; policies: string } {
  const manifest = buildAgentOperationManifest(document);
  assertNoGenericPendingAgentOperations(manifest);
  const componentSchemas = buildAgentComponentSchemas(document, manifest);
  const workflowCatalog = buildAgentWorkflowCatalog(manifest, {
    requireCuratedCards: true,
    componentSchemas,
  });
  assertAgentWorkflowExtension(
    document["x-scalius-workflows"],
    workflowCatalog,
  );
  return {
    manifest: renderAgentOperationManifestModule(manifest, workflowCatalog, componentSchemas),
    policies: renderAgentOperationPolicyModule(manifest),
  };
}

export function generateAgentOperationManifestSource(
  document: AgentOperationOpenApiDocument,
): string {
  return generateAgentOperationSources(document).manifest;
}

export function writeAgentOperationManifest(
  document: AgentOperationOpenApiDocument,
): string {
  const { manifest, policies } = generateAgentOperationSources(document);
  mkdirSync(dirname(AGENT_OPERATION_MANIFEST_PATH), { recursive: true });
  writeFileSync(AGENT_OPERATION_MANIFEST_PATH, manifest);
  writeFileSync(AGENT_OPERATION_MANIFEST_LOADER_PATH, AGENT_OPERATION_MANIFEST_LOADER_SOURCE);
  writeFileSync(AGENT_OPERATION_POLICY_PATH, policies);
  writeFileSync(AGENT_OPERATION_POLICY_LOADER_PATH, AGENT_OPERATION_POLICY_LOADER_SOURCE);
  return manifest;
}

export function generateCliWorkflowResolverCoreSource(): string {
  return `${CLI_WORKFLOW_RESOLVER_HEADER}${readFileSync(WORKFLOW_RESOLVER_CORE_SOURCE_PATH, "utf8")}`;
}

export function writeCliWorkflowResolverCore(): string {
  const source = generateCliWorkflowResolverCoreSource();
  mkdirSync(dirname(CLI_WORKFLOW_RESOLVER_CORE_PATH), { recursive: true });
  writeFileSync(CLI_WORKFLOW_RESOLVER_CORE_PATH, source);
  return source;
}

export function generateCliMediaVariantsSource(): string {
  return `${CLI_MEDIA_VARIANTS_HEADER}${readFileSync(MEDIA_VARIANTS_SOURCE_PATH, "utf8")}`;
}

export function writeCliMediaVariants(): string {
  const source = generateCliMediaVariantsSource();
  mkdirSync(dirname(CLI_MEDIA_VARIANTS_PATH), { recursive: true });
  writeFileSync(CLI_MEDIA_VARIANTS_PATH, source);
  return source;
}

export function assertCliMediaVariantsFresh(): void {
  assertFileContent(CLI_MEDIA_VARIANTS_PATH, generateCliMediaVariantsSource(), "CLI rendition ladder");
}

/**
 * One line per dashboard path: `*` for a path parameter, then each method's
 * permission (a bare name, or the rule). A rule several routes share is
 * written once. A dashboard route that declares none stops the generation.
 */
export function generateRoutePermissionsSource(document: AgentOperationOpenApiDocument): string {
  const paths = new Map<string, Array<[method: string, rule: string]>>();
  const uses = new Map<string, number>();
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const [method, operation] of Object.entries(item ?? {})) {
      const rbac = (operation as { "x-scalius-rbac"?: AgentOperationRbac } | undefined)?.["x-scalius-rbac"];
      const rule = rbac?.type === "permission" ? rbac.permission
        : rbac?.type === "anyOf" || rbac?.type === "allOf" ? { [rbac.type]: rbac.permissions }
          : rbac?.type === "allowAnyAdmin" ? { allowAnyAdmin: true } : null;
      if (!rule) {
        if (/^\/api\/v1\/(?:admin|cache)(?:\/|$)/u.test(path)) throw new Error(`${method.toUpperCase()} ${path}: a dashboard route declares its \`permission\` in createRoute.`);
        continue;
      }
      const pattern = path.replace(/\{[^}]+\}/g, "*");
      const text = JSON.stringify(rule);
      const rules = paths.get(pattern) ?? [];
      if (rules.some(([taken]) => taken === method)) throw new Error(`${method.toUpperCase()} ${path}: another route has this path under other parameter names.`);
      paths.set(pattern, [...rules, [method, text]]);
      if (typeof rule !== "string") uses.set(text, (uses.get(text) ?? 0) + 1);
    }
  }
  const shared = new Map([...uses].filter(([, count]) => count > 1).map(([text], index) => [text, `RULE_${index + 1}`]));
  const lines = [...paths].sort(([a], [b]) => (a < b ? -1 : 1)).map(([pattern, rules]) =>
    `  ${JSON.stringify(pattern)}: { ${rules.sort(([a], [b]) => (a < b ? -1 : 1)).map(([method, text]) => `${method.toUpperCase()}: ${shared.get(text) ?? text}`).join(", ")} },`);
  return `// Generated from the \`permission\` of every createRoute config in apps/api/src/routes.
// Do not edit by hand: \`pnpm generate:agent-contract\`.
import type { RoutePermissionTable, RoutePermission } from "./shared";

${[...shared].map(([text, name]) => `const ${name}: RoutePermission = ${text};`).join("\n")}

export const ROUTE_PERMISSIONS: RoutePermissionTable = {
${lines.join("\n")}
};
`;
}

export function writeRoutePermissions(document: AgentOperationOpenApiDocument): void {
  writeFileSync(ROUTE_PERMISSIONS_PATH, generateRoutePermissionsSource(document));
}

export function assertRoutePermissionsFresh(document: AgentOperationOpenApiDocument): void {
  assertFileContent(ROUTE_PERMISSIONS_PATH, generateRoutePermissionsSource(document), "route permission table");
}

/** The contract served at /api/v1/openapi.json: its Text module and the loader with its ETag. */
export function generateOpenApiContractModuleSource(
  document: AgentOperationOpenApiDocument,
): { text: string; module: string } {
  const json = JSON.stringify(document);
  const etag = `"${createHash("sha256").update(json).digest("hex")}"`;
  return {
    text: json,
    module: `// This file is generated from the finalized /api/v1 OpenAPI contract.\n// Do not edit by hand.\n\n// A Text module: a string, not compiled at isolate start.\nimport contract from "./openapi-contract.gen.txt";\n\nexport const OPENAPI_CONTRACT_JSON: string = contract;\nexport const OPENAPI_CONTRACT_ETAG = ${JSON.stringify(etag)};\n`,
  };
}

export function writeOpenApiContractModule(
  document: AgentOperationOpenApiDocument,
): void {
  const { text, module } = generateOpenApiContractModuleSource(document);
  mkdirSync(dirname(OPENAPI_CONTRACT_MODULE_PATH), { recursive: true });
  writeFileSync(OPENAPI_CONTRACT_TEXT_PATH, text);
  writeFileSync(OPENAPI_CONTRACT_MODULE_PATH, module);
}

function assertFileContent(path: string, expected: string, what: string): void {
  let actual: string;
  try {
    actual = readFileSync(path, "utf8");
  } catch {
    throw new Error(`Generated ${what} is missing at ${path}.`);
  }
  if (actual !== expected) {
    throw new Error(`Generated ${what} is stale. Regenerate it from the finalized OpenAPI contract.`);
  }
}

export function assertOpenApiContractModuleFresh(
  document: AgentOperationOpenApiDocument,
): void {
  const { text, module } = generateOpenApiContractModuleSource(document);
  assertFileContent(OPENAPI_CONTRACT_TEXT_PATH, text, "OpenAPI contract");
  assertFileContent(OPENAPI_CONTRACT_MODULE_PATH, module, "OpenAPI contract module");
}

export function assertAgentOperationManifestLoaderFresh(): void {
  assertFileContent(AGENT_OPERATION_MANIFEST_LOADER_PATH, AGENT_OPERATION_MANIFEST_LOADER_SOURCE, "agent operation manifest loader");
  assertFileContent(AGENT_OPERATION_POLICY_LOADER_PATH, AGENT_OPERATION_POLICY_LOADER_SOURCE, "agent operation policy loader");
}

export function assertCliWorkflowResolverCoreFresh(): void {
  const expected = generateCliWorkflowResolverCoreSource();
  let actual: string;
  try {
    actual = readFileSync(CLI_WORKFLOW_RESOLVER_CORE_PATH, "utf8");
  } catch {
    throw new Error(
      `Generated CLI workflow resolver is missing at ${CLI_WORKFLOW_RESOLVER_CORE_PATH}.`,
    );
  }
  if (actual !== expected) {
    throw new Error(
      "Generated CLI workflow resolver is stale. Regenerate the agent contract.",
    );
  }
}

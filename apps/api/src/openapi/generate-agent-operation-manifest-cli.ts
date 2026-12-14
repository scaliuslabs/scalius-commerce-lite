import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { declaredOperationIndex } from "./operation-registry/declared";

// The declared operations' index first: the registry and the permission
// resolver the app below loads read it (operation-registry/declared-index.ts).
writeFileSync(
  fileURLToPath(new URL("../generated/declared-operations.gen.ts", import.meta.url)),
  `// This file is generated from the declared operations (openapi/operation-registry/declared.ts).
// Do not edit by hand.

import type { DeclaredOperationIndexRow } from "../openapi/operation-registry/define";

export const DECLARED_OPERATION_INDEX: readonly DeclaredOperationIndexRow[] = ${JSON.stringify(declaredOperationIndex(), null, 2)};
`,
);

const { default: app } = await import("../app");
const { finalizeOpenApiContract } = await import("../openapi-contract");
const {
  writeCliMediaVariants,
  writeCliWorkflowResolverCore,
  writeAgentOperationManifest,
  writeOpenApiContractModule,
} = await import("./generate-agent-operation-manifest");

const spec = finalizeOpenApiContract(
  app.getOpenAPIDocument({
    openapi: "3.0.0",
    info: {
      title: "Scalius Commerce API",
      version: "1.0.0",
      description: "E-commerce platform API powering admin dashboard and storefront",
      license: {
        name: "GNU Affero General Public License v3.0",
        url: "https://www.gnu.org/licenses/agpl-3.0.html",
      },
    },
    servers: [{ url: "/", description: "Default" }],
  }),
);

const honoStylePaths = Object.keys(spec.paths ?? {}).filter((path) => /(?:^|\/):[A-Za-z_][A-Za-z0-9_]*(?=\/|$)/.test(path));
if (honoStylePaths.length > 0) {
  throw new Error(`OpenAPI paths must use {parameter} templates, not Hono :parameter syntax: ${honoStylePaths.join(", ")}`);
}

const source = writeAgentOperationManifest(spec);
writeOpenApiContractModule(spec);
writeCliWorkflowResolverCore();
writeCliMediaVariants();
console.log(
  `Generated ${source.match(/"operationId":/g)?.length ?? 0} agent operation records.`,
);

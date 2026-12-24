import app from "../app";
import { finalizeOpenApiContract } from "../openapi-contract";
import {
  writeCliMediaVariants,
  writeCliWorkflowResolverCore,
  writeAgentOperationManifest,
  writeOpenApiContractModule,
  writeRoutePermissions,
} from "./generate-agent-operation-manifest";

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
writeRoutePermissions(spec);
writeCliWorkflowResolverCore();
writeCliMediaVariants();
console.log(
  `Generated ${source.match(/"operationId":/g)?.length ?? 0} agent operation records.`,
);

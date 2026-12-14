import { readFileSync } from "node:fs";
import { defineConfig } from "@hey-api/openapi-ts";

// The one committed copy of the contract is the Worker's Text module
// (`pnpm generate:agent-contract` writes it); the SDK is generated from it.
const contract = JSON.parse(
  readFileSync(new URL("../../apps/api/src/generated/openapi-contract.gen.txt", import.meta.url), "utf8"),
);

export default defineConfig({
  input: contract,
  output: "./src/generated",
  plugins: [
    {
      name: "@hey-api/typescript",
      exportFromIndex: true,
    },
    {
      name: "@hey-api/sdk",
      exportFromIndex: true,
      // Clients authenticate themselves (the dashboard's session cookie, the
      // storefront's transport, a caller's headers), never through per-call
      // `security` schemes: leaving those out keeps every bundle's SDK small.
      auth: false,
      operations: {
        nesting: "id",
      },
    },
    {
      name: "@hey-api/client-fetch",
      bundle: true,
    },
  ],
});

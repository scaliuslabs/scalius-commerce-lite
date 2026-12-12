import { defineConfig } from "vitest/config";
import root from "../../vitest.config";

export default defineConfig({
  // test/finalized-contract.test.ts loads the API app, whose modules follow the
  // root config's conventions (`*.txt` text modules, `cloudflare:workers`).
  plugins: root.plugins,
  test: {
    clearMocks: true,
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});

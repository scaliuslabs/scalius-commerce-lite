# @scalius/api-client

The typed TypeScript SDK for the API Worker, generated from its OpenAPI contract, for the dashboard (`apps/admin-v2`) and the storefront (`apps/storefront`). The package is private and exports TypeScript source. It is not a supported third-party SDK.

## Regenerate

Run this from the repository root after you change an API route schema or response, and commit the output:

```bash
pnpm generate:sdk
```

1. `pnpm generate:agent-contract` loads the API app and writes the OpenAPI contract and the agent operation manifest to `apps/api/src/generated/`, the route permissions to `packages/core/src/auth/rbac/route-permissions/routes.gen.ts`, and the media sizes to `packages/cli/src/generated/media-variants.gen.ts`. It fails when a path uses `:param` instead of `{param}`.
2. This package's `generate` task runs `openapi-ts` on that contract and writes `src/generated/**`.

Never edit a generated file by hand. Only routes defined with `createRoute()` appear in the contract; routes registered with plain Hono methods do not.

## Files

- The contract is `apps/api/src/generated/openapi-contract.gen.txt`: the only committed copy, which the Worker serves at `GET /api/v1/openapi.json`. `openapi-ts.config.ts` reads it.
- `src/generated/` holds the types (`types.gen.ts`), one function per operation (`sdk.gen.ts`) and the default client.
- `src/client-factory.ts` and `src/index.ts` are hand-written.

The config sets `auth: false`: no call carries a security scheme. Each consumer authenticates in its own transport, the dashboard with its session cookie, the storefront with its derived token.

## Exports

| Import | Provides |
| --- | --- |
| `@scalius/api-client` | Everything below, except the `Client` and `Config` types |
| `@scalius/api-client/types` | Request and response types |
| `@scalius/api-client/sdk` | SDK functions |
| `@scalius/api-client/client` | `client` (the default instance) and the `CreateClientConfig` type |
| `@scalius/api-client/factory` | `createClient`, `createConfig` and the `Client` and `Config` types |

## Use the SDK

A function is named after the HTTP method and the path, not the `operationId`: `getApiV1AdminProducts`, `getApiV1AdminCategoriesById` (`{id}` becomes `ById`). Renaming a path renames its function. Types follow: `GetApiV1AdminProductsData` is the input, `GetApiV1AdminProductsResponses` maps status codes to bodies and `GetApiV1AdminProductsResponse` is their union.

A call takes `{ path, query, body, headers, client, throwOnError }` and returns `{ data, error, request, response }`. Without `client` it uses the default instance, which the dashboard configures once with `client.setConfig()`.

```typescript
import { createClient, createConfig } from "@scalius/api-client/factory";
import { getApiV1ProductsSearch } from "@scalius/api-client/sdk";

const client = createClient(createConfig({ baseUrl: "http://localhost:8787" }));
const { data } = await getApiV1ProductsSearch({
  client,
  query: { search: "shirt", page: 1, limit: 20 },
});
```

The API answers `{ success, data }` and the SDK does not unwrap it. Each app unwraps once: the dashboard with `apiData()` (`apps/admin-v2/src/lib/api.ts`), which throws `AdminApiResponseError` on failure, and the storefront with `unwrapEnvelope()` or `unwrapData()` (`apps/storefront/src/lib/api/unwrap.ts`).

`createClient()` never mints credentials: the caller supplies the headers. To control `fetch`, pass it to `createConfig({ baseUrl, fetch })`, as `apps/storefront/src/lib/api/transport.ts` does.

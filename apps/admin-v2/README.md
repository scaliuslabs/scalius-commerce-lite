# Merchant dashboard (`apps/admin-v2`)

A static single-page app: Vite, TanStack Router and Query, React 19, shadcn/ui on Radix and Tailwind CSS v4. It has no Worker, Wrangler config, secrets or bindings. The API Worker serves its `dist/` on the dashboard hostname, with Better Auth, the scanner cookie exchange and the API beside it (`apps/api/src/dashboard/`). UI rules are in [DESIGN.md](./DESIGN.md).

Run `pnpm dev:setup` once, then `pnpm dev:admin`, both from the repository root ([ports and parallel stacks](../../README.md#parallel-local-stacks)). Vite proxies the API paths, so development and production use the same same-origin addresses. Deploy only with the root `pnpm run deploy*` scripts.

## Build rules

- `index.html` is a blank shell. The API Worker writes the runtime base path into a `<meta>` tag and into every root-relative asset URL, so one build serves any path prefix (`src/lib/dashboard-base-path.ts`).
- The dashboard reads no env (`envDir: false`). Never write a bare `import.meta.env` or `process.env`.
- Import `@scalius/core` only as `@scalius/core/modules/<domain>/browser` or `@scalius/core/auth/rbac/*`.
- The build fails when `dist/` JavaScript contains a database client, on a reciprocal static chunk import, and on long-lived caching for anything outside `/assets/immutable/`.
- Keep the `$initial` Rolldown group in `vite.config.ts` unsplit. A size cap can split the router's strongly connected module graph and crash the app before sign-in.

## Data flow

```
SDK call (@scalius/api-client/sdk) unwrapped once by apiData() in src/lib/api.ts
  -> queryOptions wrappers (src/lib/api-query-options/)
    -> warmRouteQuery() or ensureQueryData() in the route loader
      -> useQuery or useSuspenseQuery in the component
        -> mutation hooks (src/lib/api-mutations/) that invalidate queries and toast
```

- **Timeouts.** `GET` and `HEAD` stop after 15 s. Writes never time out, so a committed write is not reported as failed.
- **Freshness.** Each query-options module sets its own `staleTime`. An edit page opens on `loadEditorRecord()`: a fresh read, unless a link's hover made one in the last 5 s, because a form takes its revision once, when it mounts.
- **Lists.** Page state lives in URL search params. The route declares `loaderDeps` and prefetches the query key the component renders. `useServerTable()` handles page-number and cursor lists. Lists page on the server (50 rows, or 20 or 100), so tables need no virtualization.
- **Idle tabs.** The client keeps data for 30 min and does not refetch on focus or reconnect. It uses `networkMode: "always"` and `retry: false`, so an offline save fails at once and never replays later.
- **Live screens** (orders, the inbox, reviews) hear the realtime hub and poll only while it is unreachable (`pollWhileOffline()`). What the hub does not announce, such as the alert bell, pending agent approvals and an app's progress, polls on its own timer. The order list never inserts a row by itself: a bar offers the new orders.
- **Scroll.** The router restores scroll on `#admin-main-scroll`. Do not add `scrollTo()` calls on route change.

## Session and routing

- Every guard decision comes from one read of `GET <base>/api/auth/dashboard-session`. `index.html` starts it before the app downloads, and `src/main.tsx` resolves the first route before it renders, so protected content never flashes for a signed-out visitor.
- The guards (`adminRouteGuard()`, then `shouldAllowAdminPath()`) only redirect. The admin API enforces the same gates on every call.
- `admin-route-context.ts` caches the verified context for 60 s and serves it stale for up to 4 hours while it refreshes. Code that changes the user's profile, 2FA state, session or permissions must call `refreshAdminRouteContext(router)`.
- Auth, setup and 2FA success paths navigate with the router, never with a full reload. A form that navigates passes no Better Auth `callbackURL`.

## Navigation performance

- Hovering or focusing a link fetches the page's code and runs its loader; every visit waits for its loader, and React Query decides freshness (`src/lib/router-loading.ts` says why).
- After the first page settles, `useWarmEverydayRouteCode()` fetches the code of the sidebar's screens in idle moments, once per build and browser, without running loaders, and not under Save Data or 2G.
- Never warm the adjacent page of Orders or Customers and never bulk-sync protected data into the browser: it multiplies requests and keeps an extra page of buyer personal data in the client cache.
- `pnpm check:admin-perf` holds the shell, the CSS and every route's first-render JavaScript to the Brotli ceilings in `scripts/admin-perf-baseline.json`, per language build, and keeps heavy libraries (Tiptap, QR scanner, PDF; phone metadata and drag and drop on the everyday screens) out of a route's first download. `--update` only lowers ceilings; `--raise <route|shell|css>` lets one rise, with the reason in the commit. `--explain <route file>` lists what a route downloads.
- With a local stack running, `pnpm check:admin-perf --runtime --admin http://localhost:4323 --cpu 4 --rtt 40 --mbps 25` times first load, route transitions and product-editor typing in headless Chrome. Run it and `pnpm quality:admin` on a router upgrade.

## Forms and settings

- `useSettingsForm()` keeps the draft and the last saved copy. A refresh keeps the fields the merchant edited and adopts the rest, comparing each top-level field as one value. A save sends `expectedRevision` and never overwrites silently: on a conflict the merchant can choose "Reload and keep my edits".
- Forms register with `SaveBar`, which owns Save, Discard and the error banner. `UnsavedChangesGuard` blocks navigation and `beforeunload` while a form is dirty.
- `useEntityFormSubmit()` creates or updates a record, invalidates the listed query keys and rejects with `SaveNotCompleted` on failure.

## Copy and language

Copy lives in `src/i18n/<feature>.ts`. Each file calls `defineMessages({ en, bn })`, and the type requires every `en` key in `bn`. Components call `useMessages(catalog)`; `i18n/index.ts` formats numbers (lakhs in Bangladesh) and dates (in the store time zone). The dashboard is one build per language, each with only its half of every catalogue, and switching language reloads once (`scripts/admin-locale-build.mjs`). So read a catalogue through `useMessages`, `translate`, `hasMessage`, `messageKeys` or `messageHalves`, never `catalog.en`.

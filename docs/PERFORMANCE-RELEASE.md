# What a release must meet

The performance thresholds release checks use, the policy behind them, and what measurements taught. How the storefront renders and how to run its checks are in [STOREFRONT-PERFORMANCE.md](./STOREFRONT-PERFORMANCE.md). Measure again before you compare, and do not present lab figures as field data.

## Thresholds

| Area | Threshold | Enforced by |
| --- | --- | --- |
| Storefront TTFB, LCP, CLS | [the `perf:storefront` table](./STOREFRONT-PERFORMANCE.md#pnpm-perfstorefront) | `pnpm perf:storefront` |
| API calls, D1 round trips and waves per page render | [per page](./STOREFRONT-PERFORMANCE.md#render-path) | the test suite |
| Storefront buyer-page JavaScript (gzip); no zod or generated SDK on the product, home or listing pages | `BUDGET_GZIP_KIB` in `apps/storefront/scripts/client-chunk-graph.mjs` | `pnpm check:storefront-budgets`, in every storefront deploy |
| Dashboard first-render JavaScript (Brotli), per language build | `scripts/admin-perf-baseline.json` | `pnpm check:admin-perf` ([how](../apps/admin-v2/README.md#navigation-performance)) |
| API Worker size | 90% of 64 MiB uncompressed | `pnpm check:api-bundle` |
| Public pages report their cache lane | `X-Cache-Status` is `HIT` or `MISS`, also for the checkout shell, whose browser copy stays `private, no-store` | `pnpm release:check` |

Run the heavy checks one at a time on a 16 GB host: `pnpm typecheck` alone peaks near 4 GB.

Policy (no script enforces it):

- **Dashboard.** A warm navigation shows first feedback within 100 ms at p75, and Interaction to Next Paint stays at or below 200 ms. Reopen its architecture only when a measured hot interaction misses one of these, for at least a 15% or 50 ms p75 gain and no p95 regression.
- **Storefront images.** Reopen image work only for a change that keeps visual fidelity and gains at least 100 ms at p75.
- **Early Hints.** Keep the preconnect hint only while a test (at least 20 paired cold runs in three data centers) shows at least 100 ms median or 150 ms p75 LCP gain and unchanged hit latency. Never extend it to a hero, product or query URL. The only other hints are the immutable files a stored page names in its head.
- **Field data.** A release passes with Good LCP, INP and CLS on enough samples in each cohort: provisionally after 7 days of real-user data, finally after 28. Label it Chromium-only.

## Lessons from measurements

- **Distance to the database dominates a miss.** Hence one batch per page, the API placed beside the database, and the deadline rule for the internal origin.
- **workerd compiles a module when something first imports it** (compatibility date 2026-11-17 or later), so the split API bundle cut the CPU to start an isolate from 318 to 143 ms. Measure in workerd, not Node.
- **A large dataset ships as a Text module.** As JSON or an object literal it is compiled with the module that holds it (about 120 ms for the Bangladesh places).
- **Images without renditions are the worst LCP case.** A 1 MB original took phone LCP from about 3.3 s to 6.8 s.
- **Zone settings.** Cache Reserve showed no benefit and is metered; a `no-transform` trial disabled Brotli and lowered scores. Both stay off.
- **A global React Compiler trial** grew the dashboard's Brotli size by 12.74%. It is not adopted.

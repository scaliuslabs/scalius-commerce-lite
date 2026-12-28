# Scalius app platform reference

For developers who build apps and themes. Start with the SDK's [quick start](../README.md#quick-start); [Read on](../README.md#read-on) says which page answers what.

## Where the contract lives

The code is the truth: when a page and the code disagree, the code wins. The contract version is `2026-10` (`PLUGIN_API_VERSION`), and within one version the contract only grows ([What we promise](promise.md), [The contract seal](commerce-hooks.md#8-the-contract-seal)).

| Import | What it holds |
| --- | --- |
| `@scalius/plugin-sdk` | `definePlugin`, `defineManifest`, the `ctx` types, `ProviderError`, `APP_ERROR_CODES` |
| `@scalius/plugin-sdk/manifest` | `parsePluginManifest`, and the contract's tables and schemas: `EVENT_TOPICS` and each topic's facts and representation, webhook signing, function inputs and outputs, custom field types, resource states, provider operations, `translationCoverage` |
| `@scalius/plugin-sdk/testing`, `@scalius/plugin-sdk/fixtures` | [The test harness](apps.md#testing), the stable-API contract checker and typed fixtures |
| `@scalius/plugin-sdk/storefront`, `@scalius/plugin-sdk/storefront/testing` | [Storefront modules](storefront.md#a-storefront-module) and their tests |
| `@scalius/plugin-sdk/island`, `@scalius/plugin-sdk/pixel` | [Islands](storefront.md#islands), [pixels](storefront.md#pixels) and their buyer events |
| `@scalius/plugin-sdk/screen` | [Full screens](apps.md#full-screens) of the dashboard |

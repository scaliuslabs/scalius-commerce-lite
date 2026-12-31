// The platform contract the authoring tools check an app against (manifest,
// handlers, images, storefront rules and fixtures). `pnpm plugin` compiles it
// from this checkout (scripts/plugin-host.mjs); the SDK's `scalius-plugin`
// carries it built in (scripts/plugin-host.sdk.mjs).
export * from "@scalius/shared/plugins";
export { pluginManifestGoneIssues, pluginManifestPolicyIssues } from "@scalius/shared/plugins/manifest-policy";
export { checkPaymentMark, checkPluginAsset, checkStorefrontPublicFile, pluginAssetFiles } from "@scalius/shared/plugins/assets";
export { screenScriptFile, screenStyleFile } from "@scalius/shared/plugins/screens";
export { storefrontReleasePartNotes } from "@scalius/shared/plugins/release-parts";
export { storefrontTemplateCardFieldNotes } from "@scalius/shared/plugins/storefront-template-fields";
// The store's own template check (install, library, apply): each template applied and run through the save checker.
export { storefrontAppThemeProblems, storefrontAppThemesMisdated } from "@scalius/shared/storefront-theme/app-templates";
export { STOREFRONT_SECTION_WORDS } from "@scalius/shared/storefront-theme/sections";
export { storefrontTemplateReleaseNotes } from "@scalius/shared/storefront-theme/template-update";
export { storefrontTemplateIconFileProblems } from "@scalius/shared/plugins/storefront-files";
export { buyerChromeSheetBytesProblem, checkedBuyerChromeSheet } from "@scalius/shared/plugins/buyer-chrome-css";
export { storefrontModuleFieldNotes, storefrontPortabilityNotes } from "@scalius/shared/plugins/storefront-portability";
export { storefrontDefinitionOf } from "../src/storefront/define";
export { checkSkinHtml, checkStorefrontHeaderHtml, FIXTURE_STORES, fixtureContext, fixtureObjects, fixtureProductCard, fixtureProductPage, fixtureSkinData, fixtureStore, storefrontShown } from "../src/storefront/testing";

// The signed release format the authoring tools sign and verify with, the
// same code a store runs. Loaded like ./contract.ts.
export * from "@scalius/shared/plugins/registry";
export { sealedStorefrontDigests, STOREFRONT_FILE_PATH, STOREFRONT_COMPONENT_LIMITS } from "@scalius/shared/plugins/storefront-components";
export { FIRST_PARTY_PLUGIN_VENDOR } from "@scalius/shared/plugins/ids";
export { verifyStorefrontFiles } from "@scalius/shared/plugins/storefront-files";

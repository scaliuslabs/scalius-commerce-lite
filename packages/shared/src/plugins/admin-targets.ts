// The Scalius resources an app meets in the dashboard: what its cards and
// actions attach to (manifest `admin.cards` / `admin.actions`) and what its
// UI links open (`{ kind: "resource" }` in ui.ts). One list, so a resource
// staff can attach to is always one a link can reach. Each has a dashboard
// page: its own detail page (a conversation's is its thread in the inbox), or
// for a variant its product's page and for a return its order's page. A leaf module: the manifest and the UI tree both
// read it without importing each other.

/** Resources a dashboard card or action can attach to, and a UI link can open. */
export const PLUGIN_ADMIN_TARGETS = ["product", "variant", "order", "customer", "category", "collection", "brand", "page", "return", "conversation"] as const;
export type PluginAdminTarget = (typeof PLUGIN_ADMIN_TARGETS)[number];

// Who may read and translate each kind of resource in Translate & adapt
// (docs/MARKETS-DESIGN.md D9): the translation permissions
// (`translations.view`, `translations.edit`: every kind, without the
// resource's own permissions; an app's read_translations and
// write_translations), or the resource's own view and edit permissions.
// One table: the API checks it per request (apps/api/src/routes/admin/
// translations.ts and resources-translations.ts), the route map opens the
// page's reads to any of the views (route-permissions/shared.ts
// TRANSLATION_VIEW), and the dashboard shows a kind's tab only to a role that
// may read it.
import { PERMISSIONS } from "./permissions";
import type { PermissionName } from "./types";

/** The kinds of resource Translate & adapt lists, in the order its tabs show them. */
export const TRANSLATION_RESOURCE_TYPES = [
  "product", "collection", "category", "brand", "page", "menu", "shipping_method", "payment_method",
] as const;
export type TranslationResourceType = (typeof TRANSLATION_RESOURCE_TYPES)[number];

/** A product's parts, translated with it in the dashboard and on their own in the app API. */
export const TRANSLATION_PART_RESOURCE_TYPES = ["product_option", "product_option_value", "product_variant"] as const;
export type TranslationPartResourceType = (typeof TRANSLATION_PART_RESOURCE_TYPES)[number];

export const TRANSLATION_TYPE_PERMISSIONS: Readonly<Record<TranslationResourceType, { view: PermissionName; edit: PermissionName }>> = {
  product: { view: PERMISSIONS.PRODUCTS_VIEW, edit: PERMISSIONS.PRODUCTS_EDIT },
  collection: { view: PERMISSIONS.COLLECTIONS_VIEW, edit: PERMISSIONS.COLLECTIONS_EDIT },
  category: { view: PERMISSIONS.CATEGORIES_VIEW, edit: PERMISSIONS.CATEGORIES_EDIT },
  brand: { view: PERMISSIONS.CATEGORIES_VIEW, edit: PERMISSIONS.CATEGORIES_EDIT },
  page: { view: PERMISSIONS.PAGES_VIEW, edit: PERMISSIONS.PAGES_EDIT },
  menu: { view: PERMISSIONS.SETTINGS_HEADER_EDIT, edit: PERMISSIONS.SETTINGS_HEADER_EDIT },
  shipping_method: { view: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW, edit: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
  payment_method: { view: PERMISSIONS.SETTINGS_GENERAL_VIEW, edit: PERMISSIONS.SETTINGS_GENERAL_EDIT },
};

/** The translation permission of an action: every kind of resource. */
export const TRANSLATION_ACTION_PERMISSIONS: Readonly<Record<"view" | "edit", PermissionName>> = {
  view: PERMISSIONS.TRANSLATIONS_VIEW,
  edit: PERMISSIONS.TRANSLATIONS_EDIT,
};

/** The editor kind a resource type is translated under (a product's parts: the product). */
function editorKind(type: TranslationResourceType | TranslationPartResourceType): TranslationResourceType {
  return (TRANSLATION_PART_RESOURCE_TYPES as readonly string[]).includes(type) ? "product" : type as TranslationResourceType;
}

/** Each permission that alone lets a role read (`view`) or translate (`edit`) this kind of resource. */
export function translationPermissionsFor(
  type: TranslationResourceType | TranslationPartResourceType,
  action: "view" | "edit",
): PermissionName[] {
  return [TRANSLATION_ACTION_PERMISSIONS[action], TRANSLATION_TYPE_PERMISSIONS[editorKind(type)][action]];
}

/** Whether a role may read (`view`) or translate (`edit`) this kind of resource. */
export function mayTranslate(
  hasPermission: (permission: string) => boolean,
  type: TranslationResourceType | TranslationPartResourceType,
  action: "view" | "edit",
): boolean {
  return translationPermissionsFor(type, action).some((permission) => hasPermission(permission));
}

/** The kinds this role may read, in tab order: the tabs Translate & adapt shows it. */
export function readableTranslationTypes(hasPermission: (permission: string) => boolean): TranslationResourceType[] {
  return TRANSLATION_RESOURCE_TYPES.filter((type) => mayTranslate(hasPermission, type, "view"));
}

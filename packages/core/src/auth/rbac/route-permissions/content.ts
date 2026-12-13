// Route permissions for the page, media and navigation API.
import { PERMISSIONS } from "../permissions";
import { TRANSLATION_EDIT, TRANSLATION_VIEW, type RoutePermissionMap } from "./shared";

/** Who manages URL redirects: the menus' editors and the SEO settings' editors. */
const URL_REDIRECTS = [PERMISSIONS.SETTINGS_HEADER_EDIT, PERMISSIONS.SETTINGS_SEO_EDIT];

export const CONTENT_ROUTE_PERMISSIONS: RoutePermissionMap = {
  // =============================================
  // Translations (MARKETS-DESIGN D9): the translation permission or each
  // resource type's own, checked again by the handler for the type it names.
  // =============================================
  "/api/v1/admin/translations/resources": {
    GET: { anyOf: TRANSLATION_VIEW },
  },
  "/api/v1/admin/translations/providers": {
    GET: { anyOf: TRANSLATION_EDIT },
  },
  "/api/v1/admin/translations/machine": {
    POST: { anyOf: TRANSLATION_EDIT },
  },
  "/api/v1/admin/translations/*/*": {
    GET: { anyOf: TRANSLATION_VIEW },
    PUT: { anyOf: TRANSLATION_EDIT },
    DELETE: { anyOf: TRANSLATION_EDIT },
  },
  // The stable app API's translations (resources-translations.ts): the
  // translation permissions only (read_translations, write_translations), so
  // no other scope reaches them; staff translate in the dashboard above.
  "/api/v1/admin/resources/translations": {
    GET: { permission: PERMISSIONS.TRANSLATIONS_VIEW },
  },
  "/api/v1/admin/resources/translations/*/*": {
    GET: { permission: PERMISSIONS.TRANSLATIONS_VIEW },
    PUT: { permission: PERMISSIONS.TRANSLATIONS_EDIT },
    DELETE: { permission: PERMISSIONS.TRANSLATIONS_EDIT },
  },
  // =============================================
  // Pages API
  // =============================================
  "/api/v1/admin/pages": {
    GET: { permission: PERMISSIONS.PAGES_VIEW },
    POST: { permission: PERMISSIONS.PAGES_CREATE },
  },
  // The stable app API's page list (resources-catalog-content.ts).
  "/api/v1/admin/resources/pages": {
    GET: { permission: PERMISSIONS.PAGES_VIEW },
  },
  "/api/v1/admin/pages/bulk-delete": {
    POST: { permission: PERMISSIONS.PAGES_DELETE },
    DELETE: { permission: PERMISSIONS.PAGES_DELETE },
  },
  "/api/v1/admin/pages/bulk-restore": {
    POST: { permission: PERMISSIONS.PAGES_EDIT },
  },
  "/api/v1/admin/pages/bulk-publish": {
    POST: { permission: PERMISSIONS.PAGES_PUBLISH },
  },
  "/api/v1/admin/pages/bulk-unpublish": {
    POST: { permission: PERMISSIONS.PAGES_PUBLISH },
  },
  "/api/v1/admin/pages/*": {
    GET: { permission: PERMISSIONS.PAGES_VIEW },
    PUT: { permission: PERMISSIONS.PAGES_EDIT },
    PATCH: { permission: PERMISSIONS.PAGES_EDIT },
    DELETE: { permission: PERMISSIONS.PAGES_DELETE },
  },
  "/api/v1/admin/pages/*/restore": {
    POST: { permission: PERMISSIONS.PAGES_EDIT },
  },
  "/api/v1/admin/pages/*/permanent": {
    DELETE: { permission: PERMISSIONS.PAGES_DELETE },
  },
  // =============================================
  // Media API
  // =============================================
  "/api/v1/admin/media": {
    GET: { permission: PERMISSIONS.MEDIA_VIEW },
    POST: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/uploads": {
    POST: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/uploads/import-url": {
    POST: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/uploads/reconcile": {
    POST: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/uploads/*": {
    GET: { permission: PERMISSIONS.MEDIA_VIEW },
    DELETE: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/uploads/*/parts/*": {
    PUT: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/uploads/*/complete": {
    POST: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/move": {
    POST: { permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS },
  },
  "/api/v1/admin/media/*": {
    GET: { permission: PERMISSIONS.MEDIA_VIEW },
    PUT: { permission: PERMISSIONS.MEDIA_UPLOAD },
    PATCH: { permission: PERMISSIONS.MEDIA_UPLOAD },
    DELETE: { permission: PERMISSIONS.MEDIA_DELETE },
  },
  "/api/v1/admin/media/*/trash": {
    POST: { permission: PERMISSIONS.MEDIA_DELETE },
  },
  "/api/v1/admin/media/*/restore": {
    POST: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/*/permanent": {
    DELETE: { permission: PERMISSIONS.MEDIA_DELETE },
  },
  "/api/v1/admin/media/*/variants": {
    POST: { permission: PERMISSIONS.MEDIA_UPLOAD },
  },
  "/api/v1/admin/media/*/original": {
    GET: { permission: PERMISSIONS.MEDIA_VIEW },
  },
  "/api/v1/admin/media/*/usage": {
    GET: { permission: PERMISSIONS.MEDIA_VIEW },
  },
  "/api/v1/admin/media/folders": {
    GET: { permission: PERMISSIONS.MEDIA_VIEW },
    POST: { permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS },
  },
  "/api/v1/admin/media/folders/*": {
    PUT: { permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS },
    DELETE: { permission: PERMISSIONS.MEDIA_MANAGE_FOLDERS },
  },
  // The stable app API's whole-menu writes (write_navigation).
  "/api/v1/admin/resources/menus": {
    POST: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  "/api/v1/admin/resources/menus/*": {
    GET: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  // =============================================
  // Navigation API
  // =============================================
  // URL redirects sit with the menus (Online store -> Navigation) and with
  // the SEO settings: either permission manages them.
  "/api/v1/admin/url-redirects": {
    GET: { anyOf: URL_REDIRECTS },
    POST: { anyOf: URL_REDIRECTS },
  },
  "/api/v1/admin/url-redirects/*": {
    DELETE: { anyOf: URL_REDIRECTS },
  },
  // The stable app API's URL redirects (resources-seo.ts): the SEO settings
  // permission only (write_seo), so write_navigation never gains them.
  "/api/v1/admin/resources/url-redirects": {
    GET: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/resources/url-redirects/batch": {
    POST: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/resources/url-redirects/*": {
    GET: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/navigation": {
    GET: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  "/api/v1/admin/navigation/*": {
    GET: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  "/api/v1/admin/navigation/*/*": {
    GET: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  "/api/v1/admin/navigation/*/*/*": {
    GET: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  "/api/v1/admin/navigation/*/*/*/*": {
    GET: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  "/api/v1/admin/navigation/*/*/*/*/*": {
    GET: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },
  "/api/v1/admin/navigation/preview-products": {
    GET: { permission: PERMISSIONS.PRODUCTS_VIEW },
    POST: { permission: PERMISSIONS.PRODUCTS_VIEW },
  },
};

// An app's own rights as staff permissions. They are rows in `permissions`
// beside the platform's own, written with the app (modules/plugins), so roles,
// personal grants and denials hold them as they hold "View orders":
//
//   app:<app id>            use this app: whatever in it asks for no right
//   app:<app id>:<right>    one of the app's `rights`
//
// They open that app's routes and nothing else. The dashboard asks these on
// every page, so this file stays free of the manifest.

const PREFIX = "app:";

/** "Use this app", or one of its rights. */
export function appPermission(pluginId: string, right?: string): string {
  return right === undefined ? `${PREFIX}${pluginId}` : `${PREFIX}${pluginId}:${right}`;
}

/** The app a permission belongs to; null for the platform's own. */
export function appOfPermission(permission: string): string | null {
  return permission.startsWith(PREFIX) ? permission.slice(PREFIX.length).split(":", 1)[0]! : null;
}

/** Whether any of these belongs to this app (`true`: to any app). */
export function holdsAppPermission(permissions: Iterable<string>, pluginId: string | true): boolean {
  const own = pluginId === true ? PREFIX : `${PREFIX}${pluginId}:`;
  // `app:acme.pos` and `app:acme.pos:sell`, never `app:acme.posh`.
  return [...permissions].some((permission) => `${permission}:`.startsWith(own));
}

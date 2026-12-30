import { presenceOfPath, presencePath, stripPresencePath } from "@scalius/shared/markets";

/**
 * The page a form sends its buyer back to (`returnTo`), which may stand under the folder of their market or language
 * (`/bn/order-success`): `check` reads it without that folder, against its own list of pages, and what it accepts goes
 * back under it. So a buyer who reads Bangla is never returned to an English page.
 */
export function checkedReturnPath(raw: string, check: (path: string) => string | null): string | null {
  const end = raw.search(/[?#]/);
  const pathname = end === -1 ? raw : raw.slice(0, end);
  const presence = presenceOfPath(pathname);
  const accepted = check(`${stripPresencePath(pathname, presence)}${raw.slice(pathname.length)}`);
  return accepted === null ? null : presencePath(presence, accepted);
}

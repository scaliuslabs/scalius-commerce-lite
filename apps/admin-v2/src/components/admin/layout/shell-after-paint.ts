// What the dashboard shell starts once its first page is up: loaded by the
// layout after the first render, so none of it is on the first download.
import { watchOverlaysForBack } from "@/components/ui/back-closes";
import { followAccountLocale } from "~/lib/account-language";
import { keepFocus } from "~/lib/focus-keeper";
import type { RouterHistory } from "@tanstack/react-router";

/** Ends the keeper of an earlier start (the shell mounted again). */
let stopKeeping: (() => void) | undefined;

export function startAfterPaint(history: RouterHistory): void {
  // Back (the browser's, Android's gesture) closes an open dialog, sheet, search palette or the navigation drawer.
  watchOverlaysForBack(history);
  // The language this staff member chose follows them to this browser.
  void followAccountLocale();
  // The keyboard's place survives a button that goes with its own action; a new page says its title.
  stopKeeping?.();
  stopKeeping = keepFocus();
  // What a create needs to survive a lost answer (lib/api.ts): here before the first one is sent.
  void import("~/lib/create-attempts").catch(() => {});
}

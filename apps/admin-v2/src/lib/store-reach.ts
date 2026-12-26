// Whether the store sells in more than one language, so the dashboard shows
// Translate & adapt in the sidebar only once there is something to translate.
// Before that the page is one click from where it belongs (Settings ›
// Languages) and still found by search. Presentation only: the page, the API
// and agents are unchanged.
//
// This module is in the first download, so it is small: the answer lives in
// a tiny store. The probe that asks the API (`StoreReachProbe`) loads after
// the first page, and the last answer is kept in this browser so a store
// that uses the page never sees it pop in.
import { useSyncExternalStore } from "react";
import type { VisibleNavItem } from "~/components/admin/layout/AdminNav";

const STORAGE_KEY = "scalius:several-languages";
const listeners = new Set<() => void>();

function remembered(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

let current = remembered();

/** Records what the API said (the probe's job); an unchanged answer changes nothing. */
export function setSeveralLanguages(next: boolean): void {
  if (next === current) return;
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, String(next));
  } catch {
    // A browser that refuses storage just asks again next time.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The last answer, until the probe replaces it. */
export function useSeveralLanguages(): boolean {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** The sidebar's list: the same sections, minus Translate & adapt while the store has one language. */
export function withoutUnusedPages(nav: readonly VisibleNavItem[], severalLanguages: boolean): VisibleNavItem[] {
  if (severalLanguages) return [...nav];
  return nav.map((item) => {
    const children = item.children.filter((child) => child.label !== undefined || child.key !== "translations");
    // A section whose only page it is (a translator's Content) keeps it.
    return children.length === 0 ? item : { ...item, children };
  });
}

import { useEffect } from "react";

/**
 * Floating overlays (popovers, menus, selects, tooltips) keep clear of the
 * 56px dashboard top bar plus an 8px gap, and 12px from the other edges. Radix
 * uses this both to flip sides and to compute the `--radix-*-available-height`
 * that caps each panel, so a panel never covers the top bar or runs off screen.
 */
export const OVERLAY_COLLISION_PADDING = { top: 64, right: 12, bottom: 12, left: 12 };

// Radix hides modal backgrounds from screen readers. Also remove their tab
// stops while they are hidden. The nodes stay their owner's: `inert` they
// already had, or that React gives or takes while the modal is open, is what
// they go back to (a panel opened behind a closing dialog is never left dead).
let scopes = 0;
let observer: MutationObserver | undefined;
/** The nodes held inert, each with the state its owner last gave it. */
const backgrounds = new Map<Element, boolean>();

function syncModalBackground(records: readonly MutationRecord[]) {
  for (const { target, attributeName } of records) {
    const node = target as Element;
    if (attributeName === "inert" && backgrounds.has(node)) backgrounds.set(node, node.hasAttribute("inert"));
  }
  for (const [node, owned] of backgrounds) {
    const hidden = scopes > 0 && node.isConnected && node.hasAttribute("data-aria-hidden");
    node.toggleAttribute("inert", hidden || owned);
    if (!hidden) backgrounds.delete(node);
  }
  if (scopes > 0) {
    for (const node of document.querySelectorAll('[data-aria-hidden="true"]')) {
      if (!backgrounds.has(node)) backgrounds.set(node, node.hasAttribute("inert"));
      node.toggleAttribute("inert", true);
    }
  }
  // The writes above are this file's own, never an owner's change.
  observer?.takeRecords();
}

/** Mount inside a Radix modal's content so it lives only while the portal does. */
export function ModalInertBackground() {
  useEffect(() => {
    if (scopes++ === 0) {
      observer = new MutationObserver(syncModalBackground);
      observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-aria-hidden", "inert"] });
    }
    syncModalBackground(observer!.takeRecords());
    return () => {
      scopes -= 1;
      syncModalBackground(observer!.takeRecords());
      if (scopes > 0) return;
      observer!.disconnect();
      observer = undefined;
    };
  }, []);
  return null;
}

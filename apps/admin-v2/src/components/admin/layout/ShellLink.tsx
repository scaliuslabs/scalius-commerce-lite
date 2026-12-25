import * as React from "react";
import { useLinkProps } from "@tanstack/react-router";
import { isCameraDocumentPath } from "@scalius/shared/scanner-auth";
import { clearListSearches } from "~/lib/list-search-clear";

type ShellLinkProps = Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "aria-current"> & {
  to: string;
  preload?: "intent" | false;
  /** The page this link stands for is the one on screen (the sidebar pill's rule). */
  current: boolean;
};

/**
 * A router link for the shell whose `aria-current` follows the dashboard's own
 * active rule, not the router's URL match: the router marks a section link
 * current on some pages and not others (search params, detail pages), and
 * marks the logo current everywhere.
 */
export const ShellLink = React.forwardRef<HTMLAnchorElement, ShellLinkProps>(
  ({ to, preload, current, children, onClick, ...props }, ref) => {
    // The menu opens a list whole: an old search left in it hides what came since.
    const open = (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey) clearListSearches();
      onClick?.(event);
    };
    const {
      "aria-current": _routerCurrent,
      "data-status": _routerStatus,
      ...link
    } = useLinkProps(
      // The scanner loads as its own document: only that document is allowed the camera.
      { to, preload, ...(isCameraDocumentPath(to) ? { reloadDocument: true } : {}), ...props, onClick: open } as Parameters<typeof useLinkProps>[0],
      ref as React.ForwardedRef<Element>,
    ) as React.ComponentPropsWithRef<"a"> & {
      "data-status"?: string;
    };
    // useLinkProps keeps `children` for itself; they go back on the anchor here.
    return (
      <a {...link} aria-current={current ? "page" : undefined}>
        {children}
      </a>
    );
  },
);
ShellLink.displayName = "ShellLink";

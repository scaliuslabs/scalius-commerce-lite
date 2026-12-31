/** What else there is to do with the theme in use, behind its "…". Loads when that is first pressed, off the page's first download. */
import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { useMessages } from "~/i18n";
import { themePageMessages } from "~/i18n/theme-page";

export default function ThemeMenu({ open, onOpenChange, trigger, actions }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  /** Each by its word, in order; one that has nothing to do now is left out. */
  actions: ReadonlyArray<readonly [word: "undoLast" | "discard" | "seeUpdate" | "compare", act: () => void] | null>;
}) {
  const t = useMessages(themePageMessages);
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map((action) => (action ? <DropdownMenuItem key={action[0]} onSelect={action[1]}>{t(action[0])}</DropdownMenuItem> : null))}
        <DropdownMenuItem asChild><Link to="/admin/online-store/theme/editor" search={{ history: true }}>{t("history")}</Link></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

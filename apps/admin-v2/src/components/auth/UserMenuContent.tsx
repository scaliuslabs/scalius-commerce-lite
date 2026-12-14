import { lazy, Suspense, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { CircleHelp, Languages, LogOut, SunMoon, UserRound } from "lucide-react";
import { toast } from "~/lib/toast";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTheme, type ThemePreference } from "@/components/admin/layout/ThemeProvider";
import { useShell } from "@/components/admin/layout/shell";
import { broadcastAdminSignOut } from "@/components/auth/AdminSessionSync";
import { clearAdminRouteContextCache } from "@/lib/admin-route-context";
import { withDashboardBasePath } from "@/lib/dashboard-base-path";
import { LOCALES, useLocale, useMessages, type Locale } from "~/i18n";
import { shellDialogMessages as shellMessages } from "~/i18n/shell-dialogs";
import type { UserMenuUser } from "./UserMenu";

// The help menu's items, for phones (the top bar's Help button shows from md): loaded when first shown.
const HelpItems = lazy(() => import("@/components/admin/layout/HelpMenu").then((module) => ({ default: module.HelpItems })));

/** The account menu itself; `UserMenu` loads it when the account button is first used. */
export default function UserMenuContent({ user, side, children, defaultOpen }: {
  user: UserMenuUser;
  side: "top" | "bottom";
  children: ReactNode;
  defaultOpen: boolean;
}) {
  const t = useMessages(shellMessages);
  const locale = useLocale();
  const { preference, setPreference } = useTheme();
  const { setHelpOpen } = useShell();
  const [signingOut, setSigningOut] = useState(false);

  const signOut = async () => {
    setSigningOut(true);
    try {
      clearAdminRouteContextCache();
      // A missing or stalled cleanup chunk must not prevent ordinary sign-out.
      let loadTimer: number | undefined;
      const push = await Promise.race([
        import("@/lib/web-push").catch(() => undefined),
        new Promise<undefined>((resolve) => { loadTimer = window.setTimeout(resolve, 2_500); }),
      ]).finally(() => window.clearTimeout(loadTimer));
      await push?.releaseThisDeviceForSignOut().catch(() => undefined);
      const { authClient } = await import("@/lib/auth-client");
      const result = await authClient.signOut();
      if (result.error) throw new Error(result.error.message);
      broadcastAdminSignOut();
      window.location.replace(withDashboardBasePath("/auth/login"));
    } catch {
      toast.error(t("signOutFailed"));
      setSigningOut(false);
    }
  };

  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent side={side} align={side === "top" ? "start" : "end"} sideOffset={8} className="w-64">
        <div className="px-2 py-1.5">
          <p className="truncate text-body font-medium">{user.name}</p>
          <p className="truncate text-body text-muted-foreground">{user.email}</p>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/admin/account">
            <UserRound className="me-2 h-4 w-4" />
            {t("myAccount")}
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <div className="flex items-center gap-2 px-2 pb-1 pt-1.5 text-body text-muted-foreground">
          <Languages className="size-4" aria-hidden />
          {t("language")}
        </div>
        <DropdownMenuRadioGroup
          value={locale}
          onValueChange={(value) => {
            // Saved to the account, so every browser this person signs in to follows; then shown (a reload).
            void import("~/lib/account-language").then(({ chooseAccountLocale }) => chooseAccountLocale(value as Locale));
          }}
        >
          {LOCALES.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} lang={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <div className="flex items-center gap-2 px-2 pb-1 pt-1.5 text-body text-muted-foreground">
          <SunMoon className="size-4" aria-hidden />
          {t("theme")}
        </div>
        <DropdownMenuRadioGroup value={preference} onValueChange={(value) => setPreference(value as ThemePreference)}>
          <DropdownMenuRadioItem value="light">{t("themeLight")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">{t("themeDark")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="system">{t("themeSystem")}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {/* Below md the top bar has no Help button: its menu lives here, as in Shopify's store menu. */}
        <div className="md:hidden">
          <div className="flex items-center gap-2 px-2 pb-1 pt-1.5 text-body text-muted-foreground">
            <CircleHelp className="size-4" aria-hidden />
            {t("help")}
          </div>
          <Suspense fallback={null}>
            <HelpItems onShortcuts={() => setHelpOpen(true)} />
          </Suspense>
          <DropdownMenuSeparator />
        </div>
        <DropdownMenuItem
          variant="destructive"
          disabled={signingOut}
          onSelect={(event) => {
            event.preventDefault();
            void signOut();
          }}
        >
          <LogOut className="me-2 h-4 w-4" />
          {t("signOut")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

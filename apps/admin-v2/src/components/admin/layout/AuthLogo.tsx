import type { ReactNode } from "react";
import { useTheme } from "~/hooks/use-theme";
// The logo URLs are host-root; the dashboard's path prefix is a runtime setting.
import { withDashboardBasePath } from "~/lib/dashboard-base-path";

// The wordmark trimmed of its padding, drawn at 3x (282x72 and 291x72) and shown
// 24px tall: black letters on the light card, white on the dark one. They live in
// public/ (the README shows logo-dark.png), so no script module carries them.
const LOGO = { light: { src: "/logo-light.png", width: 97 }, dark: { src: "/logo-dark.png", width: 94 } };

/** The logo on the pages outside the dashboard's frame: sign-in, "Sign in a device" and "Connect an AI app". */
export function AuthLogo() {
  const logo = LOGO[useTheme().theme];
  return <img src={withDashboardBasePath(logo.src)} alt="Scalius" width={logo.width} height={24} className="self-start" />;
}

/**
 * A page of one question outside the dashboard's frame (a device, an AI app),
 * where the sign-in card stands: top-anchored, so a next step never moves its heading.
 */
export function OneQuestionPage({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col items-center bg-background px-4 py-10 text-foreground">
      <div className="flex w-full max-w-md flex-col gap-4 sm:mt-[12vh]">
        <AuthLogo />
        {children}
      </div>
    </main>
  );
}

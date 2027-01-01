import { useTheme } from "~/hooks/use-theme";
// The logo URLs are host-root; the dashboard's path prefix is a runtime setting.
import { withDashboardBasePath } from "~/lib/dashboard-base-path";

// The wordmark trimmed of its padding, drawn at 3x (282x72 and 291x72) and shown
// 24px tall: black letters on the light card, white on the dark one. They live in
// public/ (the README shows logo-dark.png), so no script module carries them.
const LOGO = { light: { src: "/logo-light.png", width: 97 }, dark: { src: "/logo-dark.png", width: 94 } };

/** The logo on the pages outside the dashboard's frame: sign-in and "Sign in a device". */
export function AuthLogo() {
  const logo = LOGO[useTheme().theme];
  return <img src={withDashboardBasePath(logo.src)} alt="Scalius" width={logo.width} height={24} className="self-start" />;
}

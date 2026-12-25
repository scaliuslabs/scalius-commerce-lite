// Sign-in for the dashboard quality harness (docs/ADMIN-QUALITY.md). The
// password is never printed and never written: only the session cookies go to
// the storage state file.
import { LOCAL_ADMIN } from "../dev-local-utils.mjs";

export const readAdminCredentials = (env = process.env) =>
  ({ email: env.LOCAL_ADMIN_EMAIL || LOCAL_ADMIN.email, password: env.LOCAL_ADMIN_PASSWORD || LOCAL_ADMIN.password });

/**
 * Signs in through the real Better Auth endpoint of the audited origin
 * (the dev server proxies /api/auth), with that origin as the Origin header,
 * and returns the Playwright storage state (cookies only).
 */
export async function signInStorageState(browser, origin, credentials) {
  const context = await browser.newContext();
  try {
    const response = await context.request.post(`${origin}/api/auth/sign-in/email`, {
      headers: { "content-type": "application/json", origin },
      data: { email: credentials.email, password: credentials.password },
    });
    if (!response.ok()) {
      const body = await response.text().catch(() => "");
      throw new Error(`Sign-in answered ${response.status()}: ${body.replaceAll(credentials.password, "***").slice(0, 200)}`);
    }
    const payload = await response.json().catch(() => ({}));
    if (payload?.twoFactorRedirect) throw new Error("The local admin needs two-factor sign-in; run `pnpm dev:admin:reset` for a fresh admin.");
    return await context.storageState();
  } finally {
    await context.close();
  }
}

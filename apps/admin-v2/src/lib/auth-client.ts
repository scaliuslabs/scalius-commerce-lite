// src/lib/auth-client.ts
import { createAuthClient } from "better-auth/react";
import { twoFactorClient } from "better-auth/client/plugins";
import { withDashboardBasePath } from "./dashboard-base-path";
import { storePendingTwoFactorMethods } from "./two-factor-pending";

// Create the auth client for use in React components
// Auth endpoints live on the admin worker (same-origin), not the API worker,
// below the runtime dashboard base path when one is configured.
export const authClient = createAuthClient({
  basePath: withDashboardBasePath("/api/auth"),
  plugins: [
    twoFactorClient({
      onTwoFactorRedirect: (context) => {
        storePendingTwoFactorMethods(context?.twoFactorMethods);
      },
    }),
  ],
});

import { readWorkerCommit } from "@scalius/shared/cache-generation";
import { BUILD_ID } from "../config/build-id";
import { getWorkerEnv } from "../lib/api/runtime";

export const prerender = false;

/**
 * Health check endpoint for the storefront: the build it serves and the
 * commit its Worker version was deployed from (the version tag
 * scripts/deploy.mjs sets; null when untagged), never cached.
 */
export async function GET() {
  return new Response(
    JSON.stringify({
      status: "ok",
      buildId: BUILD_ID,
      commit: readWorkerCommit(getWorkerEnv()),
      timestamp: Date.now(),
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store, max-age=0",
        "X-Storefront-Build": BUILD_ID,
      },
    },
  );
}

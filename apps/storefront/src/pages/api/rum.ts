// POST /api/rum: the real-user performance beacon's endpoint (scripts/rum-beacon.ts).
// A report is a few dozen bytes: the page type, a device class, a connection
// word and up to three numbers. It is checked (shared/rum-report.ts) and
// written as one Workers Analytics Engine data point when the `RUM` binding
// exists; without it the report is dropped, which is the local and small capacity
// default. Nothing is logged, stored per buyer or answered with a body, and a
// cross-site post is refused. The query that reads the data is in
// docs/STOREFRONT-PERFORMANCE.md.
import type { APIRoute } from "astro";
import { isCrossOriginSubmission } from "@scalius/shared/request-origin-guard";
import { RUM_MAX_BODY_BYTES, parseRumReport, recordRumReport } from "@scalius/shared/rum-report";
import { BUILD_ID } from "../../config/build-id";
import { getWorkerEnv } from "../../lib/api/runtime";
import { readBoundedText } from "../../lib/bounded-body";

export const prerender = false;

const HEADERS = { "Cache-Control": "private, no-store" };
const answer = (status: number) => new Response(null, { status, headers: HEADERS });

export const POST: APIRoute = async ({ request }) => {
  if (isCrossOriginSubmission(request) || request.headers.get("Sec-Fetch-Site") === "cross-site") return answer(403);
  const body = await readBoundedText(request, RUM_MAX_BODY_BYTES);
  if (!body.ok) return answer(body.reason === "too_large" ? 413 : 400);
  const report = parseRumReport(body.value);
  if (!report) return answer(400);
  recordRumReport(getWorkerEnv()?.RUM, report, new URL(request.url).hostname, BUILD_ID);
  return answer(204);
};

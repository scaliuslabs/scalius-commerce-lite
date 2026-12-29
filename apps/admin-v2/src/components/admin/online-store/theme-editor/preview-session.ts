/**
 * The editor's preview session: a cookie in the storefront's frames under
 * this dashboard that makes every page they load show the draft (or one
 * published version) for half an hour. The dashboard asks the API for a
 * one-time code and hands it, by postMessage, to the storefront's embed page
 * in a hidden frame, which trades it for the cookie. One session serves every
 * frame, so it is opened once: ahead of the click (the editor's route runs
 * this when the pointer reaches for its link), used again by the next visit
 * while it lives, and renewed behind the canvas before it ends.
 */
import type { QueryClient } from "@tanstack/react-query";
import { getApiV1Platform, postApiV1AdminSettingsThemePreviewSession } from "@scalius/api-client/sdk";
import {
  THEME_EDITOR_SOURCE,
  THEME_PREVIEW_CODE,
  THEME_PREVIEW_EMBED_PATH,
  isTrustedThemeEditorEvent,
  readThemePreviewMessage,
} from "@scalius/shared/theme-editor-bridge";
import { normalizeStorefrontOrigin } from "@scalius/shared/storefront-url";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { apiData } from "~/lib/api";
import { themeWorkspaceQueryOptions } from "~/lib/api-query-options/online-store";
import { getDashboardBasePath } from "~/lib/dashboard-base-path";
import { queryKeys } from "~/lib/query-keys";

/** What a session shows: the draft, or a published version by its revision. */
export type PreviewSource = number | null;
export interface PreviewSession { origin: string; source: PreviewSource; until: number }

/** Why no session opened: the store has no address, its frame did not answer, or the API refused. */
export class PreviewSessionError extends Error {
  constructor(readonly reason: "no-url" | "blocked" | "failed") {
    super(reason);
  }
}

/** A session this close to its end is not started from: the page would outlive it. */
export const PREVIEW_SESSION_MARGIN_MS = 60_000;
const EMBED_TIMEOUT_MS = 15_000;

const key = () => `scalius.theme-editor.preview:${getDashboardBasePath()}`;

function remembered(origin: string, source: PreviewSource): PreviewSession | null {
  try {
    const session = JSON.parse(localStorage.getItem(key()) ?? "null") as PreviewSession | null;
    return session && session.origin === origin && session.source === source && session.until - Date.now() > PREVIEW_SESSION_MARGIN_MS ? session : null;
  } catch {
    return null;
  }
}

function remember(session: PreviewSession): PreviewSession {
  try {
    localStorage.setItem(key(), JSON.stringify(session));
  } catch {
    // A private window opens a session per visit.
  }
  return session;
}

/** The storefront's origin as the canvas frames it. */
export async function storefrontOrigin(queryClient: QueryClient): Promise<string> {
  const { storefrontUrl } = await queryClient.fetchQuery({
    queryKey: [...queryKeys.settings.platform(), "public"],
    queryFn: () => apiData(getApiV1Platform()),
    staleTime: 300_000,
  });
  const origin = normalizeStorefrontOrigin(storefrontUrl);
  if (!origin) throw new PreviewSessionError("no-url");
  return origin;
}

/** Hands the code to the storefront's embed page; resolves to when the cookie it set ends. */
function trade(origin: string, code: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    const finish = (settle: () => void) => {
      window.clearTimeout(timer);
      window.removeEventListener("message", receive);
      frame.remove();
      settle();
    };
    const receive = (event: MessageEvent) => {
      if (!isTrustedThemeEditorEvent(event, { origin, source: frame.contentWindow })) return;
      const message = readThemePreviewMessage(event.data);
      if (message?.type === "embed") frame.contentWindow!.postMessage({ source: THEME_EDITOR_SOURCE, type: "code", code }, origin);
      else if (message?.type === "session") {
        const { expiresAt } = message;
        finish(() => (expiresAt === null ? reject(new PreviewSessionError("failed")) : resolve(expiresAt)));
      }
    };
    const timer = window.setTimeout(() => finish(() => reject(new PreviewSessionError("blocked"))), EMBED_TIMEOUT_MS);
    window.addEventListener("message", receive);
    frame.hidden = true;
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.referrerPolicy = "no-referrer";
    frame.src = `${origin}${THEME_PREVIEW_EMBED_PATH}`;
    document.body.append(frame);
  });
}

async function openSession(queryClient: QueryClient, source: PreviewSource, draftRevision: number): Promise<PreviewSession> {
  const ask = (expectedDraftRevision: number) => apiData(postApiV1AdminSettingsThemePreviewSession({
    body: { expectedDraftRevision, ...(source === null ? {} : { sourceRevision: source }), path: "/", device: "full" },
  }));
  const [origin, session] = await Promise.all([
    storefrontOrigin(queryClient),
    ask(draftRevision).catch(async (error: unknown) => {
      // Someone saved the draft since this workspace was read: the session shows whatever is saved now.
      if (!isAdminApiConflictError(error)) throw error;
      const { draft } = await queryClient.fetchQuery({ ...themeWorkspaceQueryOptions(), staleTime: 0 });
      return ask(draft.revision);
    }),
  ]);
  const code = session.continuation.fields.continuationCode;
  if (!THEME_PREVIEW_CODE.test(code)) throw new PreviewSessionError("failed");
  return remember({ origin, source, until: await trade(origin, code) });
}

let opening: { source: PreviewSource; run: Promise<PreviewSession> } | null = null;

/** The live session for the draft or a version; opened (once, however many ask) when there is none, or when `fresh` says the last one is gone. */
export async function previewSession(queryClient: QueryClient, { source, draftRevision, fresh = false }: {
  source: PreviewSource;
  /** The saved draft revision this editor knows. */
  draftRevision: number;
  fresh?: boolean;
}): Promise<PreviewSession> {
  if (opening?.source === source) return opening.run;
  if (!fresh) {
    const session = remembered(await storefrontOrigin(queryClient), source);
    if (session) return session;
    // Another caller may have started one while the address was read.
    if (opening?.source === source) return opening.run;
  }
  const run = openSession(queryClient, source, draftRevision);
  const mine = { source, run };
  opening = mine;
  void run.catch(() => undefined).finally(() => { if (opening === mine) opening = null; });
  return run;
}

/** Opens the draft's session ahead of the editor: nothing waits for it, and the editor says what went wrong if it does. */
export function warmThemePreview(queryClient: QueryClient, draftRevision: number): void {
  if (draftRevision > 0) void previewSession(queryClient, { source: null, draftRevision }).catch(() => undefined);
}

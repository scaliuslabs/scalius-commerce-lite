// The page's half of an app's full screen (packages/shared/src/plugins/screens.ts):
// it opens the frame's one port and answers what the screen asks, making the
// app's calls itself, as the signed-in person. The checks, the queue and the
// bounds are `createScreenHost`'s, the same the SDK's test harness runs.
import { useCallback, useEffect, useRef, useState } from "react";
import { ScreenHostError, createScreenHost, type ScreenHost, type ScreenHostOptions } from "@scalius/shared/plugins/screen-host";
import { SCREEN_CONNECT_MESSAGE, type ScreenInit, type ScreenReply, type ScreenRequest } from "@scalius/shared/plugins/screens";
import { getLocale } from "~/i18n";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import type { AppAdminSurfaces } from "~/lib/api-query-options/apps";
import { downloadAppFile, fetchAppRoute } from "~/lib/app-route";
import { printAppPage } from "~/lib/app-screen-print";
import { appScreenStore } from "~/lib/app-screen-store";

/** A screen that has not started by now did not open. */
const OPEN_MS = 20_000;
/** A call the store has not answered by now is tried again (queued) or refused as offline. */
const CALL_MS = 60_000;

export type ScreenState = "opening" | "running" | "failed" | "stopped";
export type Scanned = { code: string };

/** Saves one of the app's files for a full screen, a refusal in the store's own code. */
async function downloadForScreen(appId: string, fileId: string): Promise<void> {
  try {
    await downloadAppFile(appId, fileId);
  } catch (error) {
    if (error instanceof AdminApiResponseError) throw new ScreenHostError(error.code ?? "failed", error.message || "The file could not be saved.", error.status);
    throw new ScreenHostError("offline", "The store did not answer.");
  }
}

/** One of the app's admin routes, called as the person who opened the screen. */
export function appScreenRequest(appId: string, personId: string): ScreenHostOptions["request"] {
  return async (route, call) => {
    try {
      return await fetchAppRoute(appId, route, { ...call, screenPersonId: personId, signal: AbortSignal.timeout(CALL_MS) });
    } catch (error) {
      // Someone else signed in beside the screen: it opens again as theirs. What waits is kept for its own person.
      if (error instanceof AdminApiResponseError && error.code === "other_person") window.location.reload();
      // The store answered for the app (it is off, it crashed, no permission): its own code and words.
      if (error instanceof AdminApiResponseError) throw new ScreenHostError(error.code ?? "failed", error.message || "The app could not answer.", error.status);
      throw new ScreenHostError("offline", "The store did not answer.");
    }
  };
}

export function useScreenFrame({ app, screenId, person, onClose }: {
  app: Pick<AppAdminSurfaces, "id" | "rights" | "routes" | "imageHosts">;
  screenId: string;
  person: { id: string; name: string };
  onClose: () => void;
}) {
  const [state, setState] = useState<ScreenState>("opening");
  const [queue, setQueue] = useState({ waiting: 0, refused: 0 });
  const [scanning, setScanning] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const host = useRef<ScreenHost | null>(null);
  const port = useRef<MessagePort | null>(null);
  const scanned = useRef<((result: Scanned | null) => void) | null>(null);

  const endScan = useCallback((result: Scanned | null) => {
    setScanning(false);
    scanned.current?.(result);
    scanned.current = null;
  }, []);

  const disconnect = useCallback(() => {
    host.current?.stop();
    host.current = null;
    port.current?.close();
    port.current = null;
    endScan(null);
  }, [endScan]);

  /** The frame's document loaded: it gets its port once. A second load is the screen leaving its own page. */
  const connect = (frame: HTMLIFrameElement) => {
    if (host.current) {
      disconnect();
      setState("stopped");
      return;
    }
    const channel = new MessageChannel();
    port.current = channel.port1;
    const opened = createScreenHost({
      routes: app.routes,
      store: appScreenStore(person.id, app.id),
      request: appScreenRequest(app.id, person.id),
      print: (html) => printAppPage(html, app.imageHosts),
      scan: () => new Promise((resolve) => {
        scanned.current = resolve;
        setScanning(true);
      }),
      download: (fileId) => downloadForScreen(app.id, fileId),
      close: onClose,
      state: (next) => setState(next === "started" ? "running" : "failed"),
      notify: (notice) => channel.port1.postMessage(notice),
      onQueue(counts) {
        setQueue(counts);
        // Ask the browser not to clear what waits here when it needs room.
        if (counts.waiting > 0) void navigator.storage?.persist?.().catch(() => undefined);
      },
      exclusive: (task) => navigator.locks.request(`scalius-app-screen:${person.id}:${app.id}`, task),
    });
    host.current = opened;
    channel.port1.onmessage = (event: MessageEvent<ScreenRequest>) => {
      const { id, method, args } = event.data;
      const reply = (answer: ScreenReply) => channel.port1.postMessage(answer);
      opened.handle(method, args).then(
        (value) => reply({ type: "reply", id, ok: true, value }),
        (error: ScreenHostError) => reply({ type: "reply", id, ok: false, error: { code: error.code, message: error.message, status: error.status } }),
      );
    };
    // The frame's origin is opaque, so no origin can be named: the port goes to this frame's window alone.
    frame.contentWindow?.postMessage({ type: SCREEN_CONNECT_MESSAGE }, "*", [channel.port2]);
    channel.port1.postMessage({ type: "init", appId: app.id, screenId, person, rights: app.rights, locale: getLocale(), online: navigator.onLine } satisfies ScreenInit);
    void opened.changed().catch(() => undefined);
    void opened.send();
  };

  useEffect(() => {
    const online = () => host.current?.connection(true);
    const offline = () => host.current?.connection(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      disconnect();
    };
  }, [disconnect]);

  useEffect(() => {
    if (state !== "opening") return;
    const timer = setTimeout(() => setState("failed"), OPEN_MS);
    return () => clearTimeout(timer);
  }, [attempt, state]);

  const retry = () => {
    disconnect();
    setState("opening");
    setAttempt((count) => count + 1);
  };

  const retryRefused = () => void host.current?.retryRefused().catch(() => undefined);

  return { state, queue, scanning, endScan, connect, retry, retryRefused, attempt };
}

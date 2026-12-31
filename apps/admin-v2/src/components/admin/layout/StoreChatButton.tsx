import { Suspense, useState, type CSSProperties } from "react";
import { Blocks } from "lucide-react";
import { cn } from "@scalius/shared/utils";
import { getAgentSetupOrigin } from "~/components/admin/agent-access/api";
import type { StoreChatApp } from "~/components/admin/apps/ui/nav-pages";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { lazy } from "~/lib/lazy";
import { openExtensionChat } from "./chat-extension-bridge";
import { TOP_BAR_BUTTON } from "./nav-button";

const ChatExtensionDialog = lazy(() => import("./ChatExtensionDialog"));

/**
 * The store chat's button, there while an app turns the chat on
 * (`admin.storeChat`), with that app's name and its icon as a shape in the
 * bar's own colour, like the icons beside it. With the Scalius Chat extension
 * installed it opens the extension's side panel; otherwise, or if Chrome
 * refuses, a dialog offers the download and says how to install or open it.
 */
export default function StoreChatButton({ app }: { app: StoreChatApp }) {
  const [dialog, setDialog] = useState<"setup" | "toolbar" | null>(null);
  async function open() {
    const result = await openExtensionChat(getAgentSetupOrigin);
    if (result !== "opened") setDialog(result === "refused" ? "toolbar" : "setup");
  }
  return (
    <>
      <button type="button" aria-label={app.name} title={app.name} onClick={() => void open()} className={cn(TOP_BAR_BUTTON, "shrink-0")}>
        {app.icon ? (
          <span aria-hidden data-app-icon="" className="size-5 bg-current mask-(image:--app-icon) mask-contain mask-center mask-no-repeat md:size-4" style={{ "--app-icon": `url("${withDashboardBasePath(app.icon)}")` } as CSSProperties} />
        ) : <Blocks aria-hidden />}
      </button>
      {dialog ? (
        <Suspense fallback={null}>
          <ChatExtensionDialog open onOpenChange={() => setDialog(null)} mode={dialog} />
        </Suspense>
      ) : null}
    </>
  );
}

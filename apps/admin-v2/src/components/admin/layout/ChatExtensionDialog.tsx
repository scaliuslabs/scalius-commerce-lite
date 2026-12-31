import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Download } from "lucide-react";
import { CHAT_EXTENSION_DOWNLOAD_PATH } from "@scalius/shared/chat-extension";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { CopyLine } from "~/components/admin/agent-access/AgentSetup";
import { getAgentSetupOrigin } from "~/components/admin/agent-access/api";
import { useMessages } from "~/i18n";
import { chatExtensionMessages } from "~/i18n/chat-extension";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-muted text-caption font-medium">{number}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="text-body font-medium">{title}</p>
        {children}
      </div>
    </li>
  );
}

/**
 * The chat button's dialog. `setup`: download and install the Scalius Chat
 * extension, then connect this store (the address is the same remote origin
 * agents use). Chrome tells a page about an extension only when the page
 * loads, so an open dashboard is reloaded after the install.
 * `toolbar`: the extension is here but Chrome refused to open its panel from
 * the page, so it says where the icon is. Loads on the button's first use.
 */
export default function ChatExtensionDialog({ open, onOpenChange, mode }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "setup" | "toolbar";
}) {
  const t = useMessages(chatExtensionMessages);
  const origin = useQuery({
    queryKey: ["agent-access", "setup-origin"],
    queryFn: getAgentSetupOrigin,
    enabled: open && mode === "setup",
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{mode === "toolbar" ? t("toolbarTitle") : t("title")}</DialogTitle>
          <DialogDescription>{mode === "toolbar" ? t("toolbarBody") : t("description")}</DialogDescription>
        </DialogHeader>
        {mode === "setup" ? (
          <ol className="flex flex-col gap-4">
            <Step number={1} title={t("downloadTitle")}>
              <p className="text-body text-muted-foreground">{t("downloadBody")}</p>
              <Button asChild className="self-start">
                <a href={withDashboardBasePath(CHAT_EXTENSION_DOWNLOAD_PATH)} download>
                  <Download aria-hidden />
                  {t("download")}
                </a>
              </Button>
            </Step>
            <Step number={2} title={t("installTitle")}>
              <p className="text-body text-muted-foreground">{t("installOpen")}</p>
              <CopyLine value="chrome://extensions" label={t("extensionsLabel")} copiedMessage={t("copied")} />
              <p className="text-body text-muted-foreground">{t("installBody")}</p>
            </Step>
            <Step number={3} title={t("connectTitle")}>
              {origin.data ? (
                <>
                  <p className="text-body text-muted-foreground">{t("connectBody")}</p>
                  <CopyLine value={origin.data} label={t("addressLabel")} copiedMessage={t("copied")} />
                </>
              ) : origin.isSuccess ? (
                <p className="text-body text-muted-foreground">
                  {t("noAddress")}{" "}
                  <Link to="/admin/settings/store" hash="webAddresses" className="text-link hover:underline">{t("noAddressLink")}</Link>
                </p>
              ) : null}
            </Step>
          </ol>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("close")}</Button>
          {mode === "setup" ? <Button type="button" onClick={() => window.location.reload()}>{t("reload")}</Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

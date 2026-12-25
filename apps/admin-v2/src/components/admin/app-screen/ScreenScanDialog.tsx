import { Suspense } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useMessages } from "~/i18n";
import { appScreenMessages } from "~/i18n/app-screen";
import type { Scanned } from "./use-screen-frame";
import { lazy } from "~/lib/lazy";

// The camera reader's code, loaded the first time a screen scans.
const BarcodeScanner = lazy(() => import("../scanner/BarcodeScanner").then((module) => ({ default: module.BarcodeScanner })));

/** The camera for an app's screen: the dashboard reads the code and gives the screen its text only. */
export function ScreenScanDialog({ open, onResult }: { open: boolean; onResult: (result: Scanned | null) => void }) {
  const t = useMessages(appScreenMessages);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onResult(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("scanTitle")}</DialogTitle>
          <DialogDescription>{t("scanHelp")}</DialogDescription>
        </DialogHeader>
        <Suspense fallback={<div className="aspect-video" />}>
          {open ? <BarcodeScanner isActive onScan={(code) => onResult({ code })} /> : null}
        </Suspense>
      </DialogContent>
    </Dialog>
  );
}

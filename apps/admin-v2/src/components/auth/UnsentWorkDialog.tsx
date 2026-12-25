import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useMessages } from "@/i18n";
import { appScreenMessages } from "@/i18n/app-screen";

function UnsentWorkDialog({ count, onAnswer }: { count: number; onAnswer: (signOut: boolean) => void }) {
  const t = useMessages(appScreenMessages);
  const [open, setOpen] = useState(true);
  const answer = (signOut: boolean) => {
    setOpen(false);
    onAnswer(signOut);
  };
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) answer(false); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("unsentTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("unsentBody", { count })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("stay")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => answer(true)}>{t("signOut")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Asks before signing out over work an app's screen has not sent: from any place that signs out, so it mounts itself. */
export function askToLeaveUnsentWork(count: number): Promise<boolean> {
  const place = document.createElement("div");
  document.body.append(place);
  const root = createRoot(place);
  return new Promise((resolve) => {
    let answered = false;
    root.render(<UnsentWorkDialog count={count} onAnswer={(signOut) => {
      if (answered) return;
      answered = true;
      resolve(signOut);
      // After the dialog gave the focus back.
      setTimeout(() => { root.unmount(); place.remove(); }, 500);
    }} />);
  });
}

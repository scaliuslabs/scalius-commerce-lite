import { Suspense, useEffect, useRef, type ReactNode } from "react";
import { SettingsCardLoading } from "./SettingsPage";

const FIELDS = "input:not([disabled]), button:not([disabled]), textarea:not([disabled]), select:not([disabled])";

/**
 * A dialog's form whose code loads with the first press. The dialog opens at
 * once and, with no field in it yet, on its Cancel button; the first field
 * takes the focus as the form arrives, as it would had it been there.
 */
export function ArrivingForm({ children }: { children: ReactNode }) {
  return <Suspense fallback={<SettingsCardLoading />}><Arrived>{children}</Arrived></Suspense>;
}

function Arrived({ children }: { children: ReactNode }) {
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (!form.current || !form.current.closest('[role="dialog"]')?.contains(active) || form.current.contains(active)) return;
    form.current.querySelector<HTMLElement>(FIELDS)?.focus();
  }, []);
  return <div ref={form} className="space-y-4">{children}</div>;
}

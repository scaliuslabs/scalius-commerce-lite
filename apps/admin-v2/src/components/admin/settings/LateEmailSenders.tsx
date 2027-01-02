// `EmailSenders` is one of the parts of Notifications, and the largest: its code
// loads with that part, not with the list or the other parts. The route's loader
// asks for it too, so it is there with the page's data.
import { Suspense } from "react";
import { lazy } from "~/lib/lazy";
import { SettingsCardLoading } from "./SettingsPage";

export const loadEmailSenders = () => import("./EmailSenders");
const Senders = lazy(() => loadEmailSenders().then((module) => ({ default: module.EmailSenders })));

export function EmailSenders() {
  return <Suspense fallback={<SettingsCardLoading />}><Senders /></Suspense>;
}

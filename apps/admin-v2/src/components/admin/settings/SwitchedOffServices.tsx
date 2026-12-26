// The services installed apps offer for one settings page while their switch is
// off (bKash on Payments, the Bangladesh SMS gateways on SMS): named where the
// merchant looks for them and turned on right there, through the app's own
// consent dialog. Without this a page reads "none" beside a pack that has them.
// Most stores have none, so the rows' code loads only once there is one.
import { Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { switchedOffServicesQuery, type AppProviderKind, type SwitchedOffService } from "~/lib/api-query-options/app-providers";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { lazy } from "~/lib/lazy";

const SwitchedOffServiceList = lazy(() => import("./SwitchedOffServiceList").then((module) => ({ default: module.SwitchedOffServiceList })));

export interface SwitchedOffServicesProps {
  kind: AppProviderKind | "payment";
  /** The service the merchant just turned on, for a field that chooses one. */
  onTurnedOn?: (serviceId: string) => void;
}

export function useSwitchedOffServices(kind: SwitchedOffServicesProps["kind"]): SwitchedOffService[] {
  const { canView } = useProviderPortAccess(kind);
  return useQuery({ ...switchedOffServicesQuery(kind), enabled: canView }).data ?? [];
}

export function SwitchedOffServices(props: SwitchedOffServicesProps) {
  const services = useSwitchedOffServices(props.kind);
  // Once shown it stays: turning the last one on empties the list while its dialog is still closing.
  const [shown, setShown] = useState(false);
  if (services.length > 0 && !shown) setShown(true);
  return shown ? <Suspense fallback={null}><SwitchedOffServiceList {...props} services={services} /></Suspense> : null;
}

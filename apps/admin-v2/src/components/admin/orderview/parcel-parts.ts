// The one door to all that a parcel asks of staff: its form, its menu, the decision on a courier's report,
// their words and their refusals. Load it with import() only. One door, not one per part: each more is a
// file more on every page that shares code with it (scripts/admin-chunk-plan.mjs).
export { CourierReportApply } from "./CourierReportApply";
export { CourierReportDecision } from "./CourierReportDecision";
export { ParcelActionsMenu } from "./ParcelActionsMenu";
export { ParcelBack } from "./ParcelBack";
export { ParcelWaits } from "./ParcelWaits";
export { parcelRefusal } from "~/lib/api-mutations/parcels";

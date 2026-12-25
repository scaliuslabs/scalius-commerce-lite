import { useQuery } from "@tanstack/react-query";
import { useMessages } from "~/i18n";
import { advancedSettingsMessages } from "~/i18n/settings-advanced";
import { setupGuideQueryOptions } from "~/lib/api-query-options/dashboard-home";
import { databaseSizeVars, roomUntilMonth } from "~/lib/database-room";
import { SettingsCard } from "./SettingsPage";

/** How full the store's database is and until when there is room (Home warns of the same). */
export function DatabaseRoomCard() {
  const t = useMessages(advancedSettingsMessages);
  const { data } = useQuery(setupGuideQueryOptions());
  if (!data) return null;
  const room = data.databaseStorage;
  return (
    <SettingsCard
      id="databaseRoom"
      title={t("roomTitle")}
      description={room ? (
        <>
          {t("roomUsed", databaseSizeVars(room))}{" "}
          {room.roomUntil ? t("roomUntil", { month: roomUntilMonth(room.roomUntil) }) : t(room.paceKnown ? "roomPlenty" : "roomUnknown")}
          {room.state === "ok" ? null : ` ${t("roomNext")}`}
        </>
      ) : t("roomElsewhere")}
    />
  );
}

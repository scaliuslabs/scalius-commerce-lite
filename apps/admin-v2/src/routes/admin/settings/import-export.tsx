import { createFileRoute } from "@tanstack/react-router";
import { SettingsPage } from "~/components/admin/settings/SettingsPage";
import { settingsHead } from "~/components/admin/settings/settings-nav";
import { ImportExportHub } from "~/components/admin/store-transfer/ImportExportHub";
import { useMessages } from "~/i18n";
import { storeTransferMessages } from "~/i18n/store-transfer";
import { RouteErrorComponent } from "~/lib/route-error";

export const Route = createFileRoute("/admin/settings/import-export")({
  head: () => settingsHead("importExport"),
  errorComponent: RouteErrorComponent,
  component: ImportExportPage,
});

function ImportExportPage() {
  const t = useMessages(storeTransferMessages);
  return (
    <SettingsPage page="importExport" meta={t("hubIntro")}>
      <ImportExportHub />
    </SettingsPage>
  );
}

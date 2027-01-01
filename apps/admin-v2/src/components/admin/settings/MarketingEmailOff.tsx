import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Alert } from "~/components/ui/alert";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useMessages } from "~/i18n";
import { customerMarketingMessages } from "~/i18n/customer-marketing";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { emailQuery } from "~/lib/api-query-options/settings-screens";

/** Where marketing emails would be sent from, while nobody is chosen to send them: that none goes, and where to choose. */
export function MarketingEmailOff() {
  const t = useMessages(customerMarketingMessages);
  const canView = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_VIEW);
  const off = useQuery({ ...emailQuery, enabled: canView }).data?.rows.marketing.state === "off";
  if (!off) return null;
  return (
    <Alert variant="info">
      {t("marketingEmailOff")}{" "}
      <Link to="/admin/settings/notifications" search={{ part: "email" }} hash="marketingEmail" className="text-link hover:underline">{t("marketingEmailChoose")}</Link>
    </Alert>
  );
}

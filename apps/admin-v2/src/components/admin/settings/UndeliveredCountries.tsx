// Countries a market sells to that no delivery charge serves, said where the
// merchant can act: the market's page (its own, before it goes live too) and
// Shipping (all of them). Buyers there read "We don't deliver to Belgium yet".
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Truck } from "lucide-react";
import { formatList } from "@scalius/shared/locale-words";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { usePermissions } from "~/contexts/PermissionContext";
import { getLocale, useMessages } from "~/i18n";
import { undeliveredMessages } from "~/i18n/settings-shipping";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { checkoutReadinessQuery } from "~/lib/api-query-options/settings-screens";
import { countryName } from "./markets/MarketCountryPicker";

export function UndeliveredCountries({ marketId }: { marketId?: string }) {
  const t = useMessages(undeliveredMessages);
  const { hasPermission } = usePermissions();
  const readiness = useQuery({ ...checkoutReadinessQuery, enabled: hasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_VIEW) });
  const countries = (readiness.data?.undeliveredCountries ?? []).filter((country) => !marketId || country.marketId === marketId);
  if (countries.length === 0) return null;
  const names = formatList(countries.map(({ countryCode }) => countryName(countryCode)), getLocale());
  return (
    <Alert variant="warning" data-undelivered-countries>
      <Truck aria-hidden="true" />
      <AlertTitle>{t("title", { countries: names })}</AlertTitle>
      <AlertDescription>
        <p>{t(countries.some(({ live }) => live) ? "live" : "draft")}</p>
        {marketId ? <Link to="/admin/settings/shipping" hash="deliveryCharges" className="text-link underline">{t("open")}</Link> : null}
      </AlertDescription>
    </Alert>
  );
}

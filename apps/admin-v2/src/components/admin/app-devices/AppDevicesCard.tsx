import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "~/components/ui/card";
import { Skeleton } from "~/components/ui/skeleton";
import { useMessages } from "~/i18n";
import { appDevicesMessages } from "~/i18n/app-devices";
import { appSignInsQueryOptions } from "~/lib/api-query-options/app-sign-ins";
import { AppDeviceList } from "./AppDeviceList";

/** On the page of an app that takes devices: every phone and card reader signed in to it, for whoever manages apps. */
export function AppDevicesCard({ appId }: { appId: string }) {
  const t = useMessages(appDevicesMessages);
  const query = useQuery(appSignInsQueryOptions(appId));
  const signIns = query.data?.signIns ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("listTitle")}</CardTitle>
        <CardDescription>{t("listBody")}</CardDescription>
      </CardHeader>
      <CardContent>
        {query.isPending ? (
          <Skeleton className="h-4 w-56 max-w-full" aria-label={t("loading")} />
        ) : query.error ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-body" role="alert">
            {t("listFailed")}
            <Button type="button" variant="outline" size="sm" loading={query.isFetching} onClick={() => void query.refetch()}>{t("retry")}</Button>
          </div>
        ) : signIns.length === 0 ? (
          <p className="text-body text-muted-foreground">{t("listEmpty")}</p>
        ) : (
          <AppDeviceList signIns={signIns} of={{ appId }} />
        )}
      </CardContent>
      <CardFooter className="justify-end">
        <Button asChild variant="outline">
          <Link to="/device">{t("enterTitle")}</Link>
        </Button>
      </CardFooter>
    </Card>
  );
}

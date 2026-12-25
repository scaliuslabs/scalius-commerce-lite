import { useQueryClient } from "@tanstack/react-query";
import { putApiV1AdminCustomersById } from "@scalius/api-client/sdk";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { customerPageMessages } from "~/i18n/customer-page";
import { apiData } from "~/lib/api";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import { useCommand } from "~/lib/use-command";

/**
 * Under the phone of a customer whose number may be somebody else's: until staff
 * say it is right (here) or save another, nobody who proves it gets the record.
 */
export function UnconfirmedPhone({ customerId }: { customerId: string }) {
  const t = useMessages(customerPageMessages);
  const queryClient = useQueryClient();
  const confirm = useCommand({
    mutationFn: () => apiData(putApiV1AdminCustomersById({ path: { id: customerId }, body: { phoneConfirmed: true } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.customers.all }),
    onError: () => toast.error(t("phoneConfirmFailed")),
  });
  return (
    <Alert variant="warning">
      <AlertDescription>
        <div className="flex flex-col items-start gap-2">
          {t("phoneUnconfirmed")}
          <Button type="button" variant="outline" size="sm" loading={confirm.isPending} onClick={() => confirm.mutate()}>{t("phoneIsRight")}</Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

import { useQueryClient } from "@tanstack/react-query";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { ChoiceField, Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { getServerFnError } from "~/lib/api-helpers";
import { saveCustomerTaxExemption } from "~/lib/api-mutations/customers";
import { customerQueryOptions, type CustomerDto } from "~/lib/api-query-options/customers";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import { useMessages } from "~/i18n";
import { customerTaxExemptionMessages } from "~/i18n/customer-tax-exemption";
import { resourceMessages } from "~/i18n/resource";
import { useCommand } from "~/lib/use-command";

/** The longest exemption number the API accepts (`TAX_EXEMPTION_ID_MAX_LENGTH`). */
const EXEMPTION_NUMBER_MAX = 64;

/**
 * The customer page's Tax exemption card: a tax-exempt customer's orders pay
 * no tax and the optional exemption number (a VAT registration or resale
 * certificate) is printed on their invoices. Saves with its own button;
 * without the customers.edit permission it only shows the state.
 */
export function CustomerTaxExemptionCard({ customerId, taxExempt, taxExemptionId, canEdit }: {
  customerId: string;
  taxExempt: boolean;
  taxExemptionId: string | null;
  canEdit: boolean;
}) {
  const t = useMessages(customerTaxExemptionMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const { draft: { taxExempt: exempt, taxExemptionId: number }, setDraft, entry } = useRecordDraft({ taxExempt, taxExemptionId }, {
    toDraft: (from: Pick<CustomerDto, "taxExempt" | "taxExemptionId"> | null) => ({ taxExempt: from!.taxExempt, taxExemptionId: from!.taxExemptionId ?? "" }),
    latest: () => queryClient.fetchQuery({ ...customerQueryOptions(customerId), staleTime: 0 }),
    send: async (_draft, from, changed) => {
      const result = await saveCustomerTaxExemption(customerId, {
        ...changed((next) => ({ taxExempt: next.taxExempt, taxExemptionId: next.taxExempt ? next.taxExemptionId.trim() || null : null })),
        expectedTaxExempt: from!.taxExempt,
        expectedTaxExemptionId: from!.taxExemptionId,
      });
      queryClient.setQueryData<CustomerDto>(queryKeys.customers.detail(customerId), (customer) =>
        customer ? { ...customer, ...result } : customer);
      void queryClient.invalidateQueries({ queryKey: queryKeys.customers.list() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.customers.history(customerId) });
    },
    // A number without the exemption is nothing.
    coupled: { exemption: ["taxExempt", "taxExemptionId"] },
    fields: (path) => ({ taxExempt: "customer-tax-exempt", taxExemptionId: "customer-tax-exemption-id" } as Record<string, string>)[path],
  });
  const save = useCommand({ mutationFn: entry.save, onSuccess: () => toast.success(t("saved")) });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {canEdit ? (
          <>
            <ChoiceField
              id="customer-tax-exempt"
              label={t("taxExempt")}
              help={t("help")}
              control={(
                <Switch
                  id="customer-tax-exempt"
                  checked={exempt}
                  disabled={save.isPending}
                  aria-describedby="customer-tax-exempt-help"
                  onCheckedChange={(on) => setDraft((current) => ({ ...current, taxExempt: on }))}
                />
              )}
            />
            {exempt ? (
              <Field id="customer-tax-exemption-id" label={t("exemptionNumber")} optional help={t("exemptionNumberHelp")}>
                <Input
                  id="customer-tax-exemption-id"
                  value={number}
                  maxLength={EXEMPTION_NUMBER_MAX}
                  disabled={save.isPending}
                  autoComplete="off"
                  onChange={(event) => setDraft((current) => ({ ...current, taxExemptionId: event.target.value }))}
                />
              </Field>
            ) : null}
            {save.isError ? (
              <p role="alert" className="text-body text-destructive">{getServerFnError(save.error, r("actionFailed"))}</p>
            ) : null}
            {entry.dirty ? (
              <Button type="button" loading={save.isPending} onClick={() => save.mutate()}>{t("save")}</Button>
            ) : null}
          </>
        ) : (
          <div className="space-y-1">
            <p className="text-body font-medium">{t(taxExempt ? "stateExempt" : "stateNotExempt")}</p>
            {taxExempt && taxExemptionId ? (
              <p className="break-words text-body text-muted-foreground">{t("numberLabel", { number: taxExemptionId })}</p>
            ) : null}
            <p className="text-body text-muted-foreground">{t("help")}</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

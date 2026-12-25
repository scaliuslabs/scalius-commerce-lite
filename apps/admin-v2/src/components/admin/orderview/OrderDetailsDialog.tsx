import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { adminPhoneSchema } from "~/lib/admin-phone-schema";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Form, FormField } from "~/components/ui/form";
import { Input } from "~/components/ui/input";
import { AdminPhoneInput, normalizeAdminPhone } from "~/components/admin/shared/AdminPhoneInput";
import { AddressFields, SkipAddressValidation, useAddressErrors } from "~/components/admin/address/AddressFields";
import { BillingAddressFields } from "~/components/admin/address/BillingAddressFields";
import {
  orderAddressDraft,
  orderAddressInput,
  orderBillingDraft,
  orderBillingInput,
  readAddressProblems,
  readBillingAddressProblems,
  usesLocationPicker,
  type AddressDraft,
  type AddressProblem,
  type AddressProblemField,
} from "~/components/admin/address/address-draft";
import { useMessages } from "~/i18n";
import { orderAddressEditMessages as orderDetailMessages } from "~/i18n/order-address-edit";
import { realtimeMergeMessages } from "~/i18n/realtime-merge";
import { resourceMessages } from "~/i18n/resource";
import { isOrderConflict, orderErrorMessage, useUpdateOrderDetails } from "~/lib/api-mutations/orders";
import type { Order } from "./types";
import { Field } from "~/components/ui/field";
import { countryName } from "~/lib/country-name";
import { sameFormValue } from "~/lib/form-values";
import { formatAddressLines } from "~/lib/location-presentation";

interface OrderDetails {
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  shipping: AddressDraft;
  billing: AddressDraft;
}
const DETAIL_LABELS = {
  customerName: "details.name",
  customerPhone: "details.phone",
  customerEmail: "details.emailChanged",
  shipping: "details.address",
  billing: "details.billing",
} as const satisfies Record<keyof OrderDetails, string>;
const DETAILS = Object.keys(DETAIL_LABELS) as Array<keyof OrderDetails>;

/**
 * Customer, delivery and billing details of an order that hasn't shipped
 * (Shopify's address modal). An order that ships nothing has no delivery
 * address to edit; its billing address is optional.
 */
export function OrderDetailsDialog({ order, open, onOpenChange }: {
  order: Order;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(orderDetailMessages);
  const r = useMessages(resourceMessages);
  const merge = useMessages(realtimeMergeMessages);
  const mutation = useUpdateOrderDetails();
  const schema = useMemo(() => z.object({
    customerName: z.string().trim().min(3, t("details.nameInvalid")).max(100, t("details.nameInvalid")),
    customerPhone: adminPhoneSchema(),
    customerEmail: z.union([z.literal(""), z.email(t("details.emailInvalid"))]),
  }), [t]);
  type Values = z.input<typeof schema>;
  const values = (): Values => ({
    customerName: order.customerName,
    customerPhone: normalizeAdminPhone(order.customerPhone ?? ""),
    customerEmail: order.customerEmail ?? "",
  });
  const form = useForm<Values>({ resolver: zodResolver(schema), mode: "onBlur", defaultValues: values() });
  // The address is its own draft: its fields follow its country's rules.
  // What this dialog edits. The order's version also moves for a note or a payment, which never
  // refuse the edit; `base` moves with those, and keeps its version once someone else changed a
  // detail that is being edited here too.
  const details: OrderDetails = { ...values(), shipping: orderAddressDraft(order), billing: orderBillingDraft(order, order.shippingCountryCode ?? undefined) };
  const [base, setBase] = useState({ version: order.version, details });
  // The refusal was shown with what changed: the next save goes over it.
  const [warned, setWarned] = useState(false);
  const [address, setAddress] = useState<AddressDraft>(() => orderAddressDraft(order));
  const [localErrors, setLocalErrors] = useState<Partial<Record<AddressProblemField, string>>>({});
  const [problems, setProblems] = useState<AddressProblem[] | null>(null);
  const [skipValidation, setSkipValidation] = useState(false);
  const serverErrors = useAddressErrors(problems, address.countryCode);
  const ships = order.requiresShipping !== false;
  // The billing address is sent only once staff change it, so an older order stays without one.
  const [billing, setBilling] = useState<AddressDraft>(() => orderBillingDraft(order, order.shippingCountryCode ?? undefined));
  const [billingSame, setBillingSame] = useState(!order.billingCountryCode);
  const [billingDirty, setBillingDirty] = useState(false);
  const [billingProblems, setBillingProblems] = useState<AddressProblem[] | null>(null);
  const billingErrors = useAddressErrors(billingProblems, billing.countryCode);

  useEffect(() => {
    if (!open) return;
    setBase({ version: order.version, details });
    setWarned(false);
    form.reset(values());
    setAddress(orderAddressDraft(order));
    setLocalErrors({});
    setProblems(null);
    setSkipValidation(Boolean(order.shippingValidationSkipped || order.billingValidationSkipped));
    setBilling(orderBillingDraft(order, order.shippingCountryCode ?? undefined));
    // Ticked unless the order has a billing address of its own.
    setBillingSame(!order.billingCountryCode);
    setBillingDirty(false);
    setBillingProblems(null);
    mutation.reset();
    // Start from the saved order every time the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // A refreshed order under the open dialog: a detail not edited here takes the newer value.
  useEffect(() => {
    if (!open || sameFormValue(details, base.details)) return;
    const mine: OrderDetails = { ...form.getValues(), shipping: address, billing: billingDirty ? billing : base.details.billing };
    const next = { ...details };
    for (const key of DETAILS) {
      if (sameFormValue(mine[key], details[key])) continue;
      if (!sameFormValue(mine[key], base.details[key])) Object.assign(next, { [key]: base.details[key] });
      else if (key === "shipping") setAddress(details.shipping);
      else if (key === "billing") {
        setBilling(details.billing);
        setBillingSame(!order.billingCountryCode);
      } else form.setValue(key, details[key]);
    }
    setBase({ version: sameFormValue(next, details) ? order.version : base.version, details: next });
    // Runs for a newer order, not for what is typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order]);
  const changed = DETAILS.filter((key) => !sameFormValue(base.details[key], details[key]));
  const shown = (key: keyof OrderDetails) => {
    const value = details[key];
    return (typeof value === "string" ? value : formatAddressLines(value, countryName).join(", ")) || merge("emptyValue");
  };

  /** Bangladesh keeps its rules here (a full line, a city and a thana); another country's are checked by the API. */
  const checkAddress = (draft: AddressDraft) => {
    const errors: Partial<Record<AddressProblemField, string>> = {};
    const line = draft.line1.trim();
    if (usesLocationPicker(draft.countryCode)) {
      if (line.length < 10 || line.length > 500) errors.line1 = t("details.addressInvalid");
      if (!draft.city) errors.city = t("details.cityRequired");
      if (!draft.zone) errors.zone = t("details.zoneRequired");
    } else if (!line) {
      errors.line1 = t("details.addressInvalid");
    }
    return errors;
  };

  const submit = form.handleSubmit((data) => {
    const errors = ships ? checkAddress(address) : {};
    setLocalErrors(errors);
    if (Object.keys(errors).length > 0) return;
    mutation.mutate({
      orderId: order.id,
      expectedVersion: changed.length === 0 || warned ? order.version : base.version,
      customerName: data.customerName.trim(),
      customerPhone: data.customerPhone,
      customerEmail: data.customerEmail.trim() || null,
      ...(ships ? orderAddressInput(address) : {}),
      ...(billingDirty ? orderBillingInput(billing, ships && billingSame) : {}),
      ...(skipValidation ? { skipAddressValidation: true } : {}),
    }, {
      onSuccess: () => onOpenChange(false),
      onError: (error) => {
        if (isOrderConflict(error)) setWarned(true);
        setProblems(readAddressProblems(error));
        setBillingProblems(readBillingAddressProblems(error));
      },
    });
  });
  const addressErrors = { ...serverErrors, ...localErrors };

  return (
    <Dialog open={open} onOpenChange={mutation.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("details.title")}</DialogTitle>
          <DialogDescription>{t("details.help")}</DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form id="order-details-form" method="post" className="space-y-4" onSubmit={(event) => void submit(event)} noValidate>
            {mutation.isError && !problems && !billingProblems ? <Alert variant="destructive"><AlertDescription>
              {warned && changed.length > 0
                ? t("details.changedMeanwhile", { changes: changed.map((key) => `${t(DETAIL_LABELS[key])}: ${shown(key)}`).join(" · ") })
                : orderErrorMessage(mutation.error)}
            </AlertDescription></Alert> : null}
            <FormField
              control={form.control}
              name="customerName"
              render={({ field, fieldState }) => (
                <Field label={t("details.name")} error={fieldState.error?.message}><Input {...field} autoComplete="name" /></Field>
              )}
            />
            <FormField
              control={form.control}
              name="customerPhone"
              render={({ field, fieldState }) => (
                <Field label={t("details.phone")} error={fieldState.error?.message}>
                  <AdminPhoneInput value={field.value} onChange={field.onChange} onBlur={field.onBlur} required />
                </Field>
              )}
            />
            <FormField
              control={form.control}
              name="customerEmail"
              render={({ field, fieldState }) => (
                <Field label={t("details.email")} error={fieldState.error?.message}><Input {...field} type="email" autoComplete="email" /></Field>
              )}
            />
            {ships ? (
              <AddressFields
                idPrefix="order-details-address"
                value={address}
                onChange={(next) => {
                  setAddress(next);
                  if (Object.keys(localErrors).length > 0) setLocalErrors(checkAddress(next));
                }}
                errors={addressErrors}
                disabled={mutation.isPending}
              />
            ) : null}
            <BillingAddressFields
              idPrefix="order-details-billing"
              ships={ships}
              sameAsShipping={billingSame}
              onSameAsShippingChange={(checked) => {
                setBillingSame(checked);
                setBillingDirty(true);
              }}
              value={billing}
              onChange={(next) => {
                setBilling(next);
                setBillingDirty(true);
              }}
              errors={billingErrors}
              disabled={mutation.isPending}
            />
            {problems || billingProblems ? (
              <SkipAddressValidation
                id="order-details-skip-validation"
                checked={skipValidation}
                onCheckedChange={setSkipValidation}
                disabled={mutation.isPending}
              />
            ) : null}
          </form>
        </Form>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>
            {r("cancel")}
          </Button>
          <Button type="submit" form="order-details-form" loading={mutation.isPending}>{r("save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

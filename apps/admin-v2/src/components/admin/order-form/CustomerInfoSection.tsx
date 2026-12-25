import React from "react";
import { getStoreRegion } from "~/lib/store-time-zone";
import { addressCountry } from "@scalius/shared/place-fields";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWatch } from "react-hook-form";
import { ADMIN_PERMISSIONS } from "@/lib/admin-permissions";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormField } from "@/components/ui/form";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useOrderForm } from "./OrderFormContext";
import { orderNeedsAddress } from "./order-line-properties";
import { AddressFields, SkipAddressValidation } from "@/components/admin/address/AddressFields";
import type { AddressDraft, AddressProblemField } from "@/components/admin/address/address-draft";
import { deliveryLocationByIdQueryOptions } from "@/lib/api-query-options/delivery";
import { AdminPhoneInput, normalizeAdminPhone } from "@/components/admin/shared/AdminPhoneInput";
import { SearchableSelect, type SearchableSelectLoader } from "@/components/ui/searchable-select";
import { queryKeys } from "@/lib/query-keys";
import type { OrderFormInput } from "./types";
import { usePermissions } from "@/contexts/PermissionContext";
import { customersQueryOptions } from "@/lib/api-query-options/customers";
import { useDebounce } from "@/hooks/use-debounce";
import { useMessages } from "@/i18n";
import { orderFormMessages } from "@/i18n/order-form";
import { toE164Phone } from "@/lib/admin-phone-schema";
import { customerFill, findCustomerByPhone, isGuestRecord, resolveSavedPlaces, savedCustomerName, type SavedCustomer, type SavedPlaceIssue } from "./customer-lookup";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { locationMessages } from "@/i18n/location";
import { Field } from "~/components/ui/field";

/** Element ids of the address fields (`AddressFields` with the "order" prefix), to focus on a validation error. */
export const ORDER_ADDRESS_IDS = {
  shippingCountryCode: "order-country",
  shippingAddress: "order-line1",
  shippingAddressLine2: "order-line2",
  shippingDependentLocality: "order-dependentLocality",
  shippingLocality: "order-locality",
  shippingAdminArea: "order-adminArea",
  shippingPostalCode: "order-postalCode",
  shippingCompany: "order-company",
  city: "order-city",
  zone: "order-zone",
  area: "order-area",
} as const;

const addressStart = (): Partial<OrderFormInput> => ({
  shippingCountryCode: getStoreRegion(), shippingAddress: "", shippingAddressLine2: "", shippingDependentLocality: "", shippingLocality: "",
  shippingAdminArea: "", shippingPostalCode: "", shippingCompany: "", city: "", zone: "", area: null, cityName: "", zoneName: "", areaName: null,
});

/**
 * New orders only: once the phone is a complete number, finds the saved
 * customer with that number and fills the fields the merchant left empty
 * (name, email, last address). The phone goes to the API, never the URL.
 * `choose` starts the customer over from one picked by name.
 */
function useReturningCustomer() {
  const { form, isEdit } = useOrderForm();
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const phone = useWatch({ control: form.control, name: "customerPhone" });
  // Null while the number is still partial. With its country code it means one phone, whatever the store's country.
  const term = useDebounce(toE164Phone(phone ?? ""), 400);
  const enabled = !isEdit && term !== null && hasPermission(ADMIN_PERMISSIONS.CUSTOMERS_VIEW);
  const lookup = useQuery({
    ...customersQueryOptions({ page: 1, limit: 5, search: term ?? "" }),
    enabled,
    retry: false,
  });
  const customer = enabled && lookup.data
    ? findCustomerByPhone(lookup.data.customers, phone ?? "")
    : null;
  const [filledFor, setFilledFor] = React.useState<{ phone: string; filled: boolean; placeIssue: SavedPlaceIssue | null } | null>(null);

  /** Fills what is empty from the customer's record; nothing once `cancelled` says so. */
  const fillFrom = React.useCallback(async (customer: SavedCustomer, cancelled: () => boolean) => {
    // A saved Bangladesh City → Thana → Area is used as far as each is still an active delivery place.
    const saved = customer.defaultAddress?.countryCode === "BD" ? customer.defaultAddress : null;
    const read = (id: string | null | undefined) => id
      ? queryClient.fetchQuery(deliveryLocationByIdQueryOptions(id)).catch(() => null)
      : Promise.resolve(null);
    const [cityRecord, zoneRecord, areaRecord] = saved
      ? await Promise.all([read(saved.city), read(saved.zone), read(saved.area)])
      : [null, null, null];
    if (cancelled()) return;
    const places = saved
      ? resolveSavedPlaces(saved, { city: cityRecord, zone: zoneRecord, area: areaRecord })
      : { known: {}, issue: null };
    const values = form.getValues();
    const fill = customerFill(customer, {
      customerName: values.customerName ?? "",
      customerEmail: values.customerEmail ?? null,
      shippingCountryCode: values.shippingCountryCode ?? getStoreRegion(),
      shippingAddress: values.shippingAddress ?? "",
      city: values.city ?? "",
      zone: values.zone ?? "",
      area: values.area ?? null,
    }, places.known);
    const set = { shouldDirty: true, shouldValidate: true };
    if (fill.customerName !== undefined) form.setValue("customerName", fill.customerName, set);
    if (fill.customerEmail !== undefined) form.setValue("customerEmail", fill.customerEmail, set);
    if (fill.shippingCountryCode !== undefined) form.setValue("shippingCountryCode", fill.shippingCountryCode, set);
    if (fill.shippingAddress !== undefined) form.setValue("shippingAddress", fill.shippingAddress, set);
    for (const name of ["shippingAddressLine2", "shippingDependentLocality", "shippingLocality", "shippingAdminArea", "shippingPostalCode"] as const) {
      if (fill[name] !== undefined) form.setValue(name, fill[name], set);
    }
    if (fill.city !== undefined) {
      // Names first: the pickers label the saved choice without searching for it.
      form.setValue("cityName", places.known.city?.name ?? "");
      form.setValue("zoneName", places.known.zone?.name ?? "");
      form.setValue("areaName", places.known.area?.name ?? null);
      form.setValue("city", fill.city, set);
    }
    if (fill.zone !== undefined) form.setValue("zone", fill.zone, set);
    if (fill.area !== undefined) form.setValue("area", fill.area, set);
    // Found by its phone, so it has one. A saved place left out is explained only when the address was filled.
    setFilledFor({
      phone: customer.phone ?? "",
      filled: Object.keys(fill).length > 0,
      placeIssue: fill.shippingAddress !== undefined || fill.city !== undefined ? places.issue : null,
    });
  }, [form, queryClient]);

  React.useEffect(() => {
    if (!customer || filledFor?.phone === customer.phone) return;
    let cancelled = false;
    void fillFrom(customer, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [customer, filledFor, fillFrom]);

  // The last one chosen wins: a slower read of an earlier choice fills nothing.
  const chosen = React.useRef<SavedCustomer | null>(null);
  const choose = (picked: SavedCustomer) => {
    chosen.current = picked;
    const set = { shouldDirty: true, shouldValidate: form.formState.isSubmitted };
    // Another customer's address never stays on this one's order.
    for (const [name, value] of Object.entries(addressStart())) form.setValue(name as keyof OrderFormInput, value as never, set);
    form.setValue("customerName", savedCustomerName(picked), set);
    form.setValue("customerEmail", picked.email, set);
    form.setValue("customerPhone", picked.phone ? normalizeAdminPhone(picked.phone) : "", set);
    // Counted as filled from here on, so finding the same phone again fills nothing twice.
    setFilledFor({ phone: picked.phone ?? "", filled: true, placeIssue: null });
    void fillFrom(picked, () => chosen.current !== picked);
  };

  const current = customer && filledFor?.phone === customer.phone ? filledFor : null;
  return {
    canChoose: !isEdit && hasPermission(ADMIN_PERMISSIONS.CUSTOMERS_VIEW),
    choose,
    match: customer ? { customer, filled: current?.filled ?? false, placeIssue: current?.placeIssue ?? null } : null,
  };
}

const CUSTOMER_PAGE_SIZE = 20;

/** Starts the order from a saved customer found by name, phone or email. */
function ChooseCustomer({ onChoose }: { onChoose: (customer: SavedCustomer) => void }) {
  const t = useMessages(orderFormMessages);
  const queryClient = useQueryClient();
  const found = React.useRef(new Map<string, SavedCustomer>());
  const load: SearchableSelectLoader = async ({ search, page }) => {
    const { customers, pagination } = await queryClient.fetchQuery(customersQueryOptions({ page, limit: CUSTOMER_PAGE_SIZE, ...(search ? { search } : {}) }));
    for (const customer of customers) found.current.set(customer.id, customer);
    return {
      options: customers.map((customer) => ({
        value: customer.id,
        label: savedCustomerName(customer) || customer.phone || customer.email || t("name"),
        description: [customer.phone, customer.email].filter(Boolean).join(" · ") || undefined,
      })),
      hasMore: page < pagination.totalPages,
    };
  };
  return (
    <SearchableSelect
      value=""
      triggerClassName="w-full"
      ariaLabel={t("chooseCustomer")}
      placeholder={t("chooseCustomer")}
      searchPlaceholder={t("searchCustomers")}
      load={load}
      queryKey={[...queryKeys.customers.all, "order-picker"]}
      onValueChange={(id) => {
        const customer = found.current.get(id);
        if (customer) onChoose(customer);
      }}
    />
  );
}

/** The order's address fields as the form holds them (flat `shipping*` values plus Bangladesh's ids). */
const ORDER_ADDRESS_FIELDS = {
  countryCode: "shippingCountryCode",
  line1: "shippingAddress",
  line2: "shippingAddressLine2",
  dependentLocality: "shippingDependentLocality",
  locality: "shippingLocality",
  adminArea: "shippingAdminArea",
  postalCode: "shippingPostalCode",
  company: "shippingCompany",
  city: "city",
  zone: "zone",
  area: "area",
} as const;

/** The delivery address: the shared country-aware editor bound to the order form. */
function OrderAddressFields() {
  const { form, refs, handleKeyDown } = useOrderForm();
  const values = useWatch({
    control: form.control,
    name: [
      "shippingCountryCode", "shippingAddress", "shippingAddressLine2", "shippingDependentLocality", "shippingLocality",
      "shippingAdminArea", "shippingPostalCode", "shippingCompany", "city", "zone", "area", "cityName", "zoneName", "areaName",
    ],
  });
  const [countryCode, line1, line2, dependentLocality, locality, adminArea, postalCode, company, city, zone, area, cityName, zoneName, areaName] = values;
  const draft: AddressDraft = {
    countryCode: addressCountry(countryCode),
    name: "",
    company: company ?? "",
    line1: line1 ?? "",
    line2: line2 ?? "",
    dependentLocality: dependentLocality ?? "",
    locality: locality ?? "",
    adminArea: adminArea ?? "",
    postalCode: postalCode ?? "",
    city: city || null,
    zone: zone || null,
    area: area || null,
    cityName: cityName ?? "",
    zoneName: zoneName ?? "",
    areaName: areaName ?? "",
  };
  const errors = form.formState.errors;
  const fieldErrors = Object.fromEntries(
    Object.entries(ORDER_ADDRESS_FIELDS).map(([field, name]) => [field, errors[name]?.message as string | undefined]),
  ) as Partial<Record<AddressProblemField, string>>;
  // An edit marks the form dirty so Save turns on; a picked place revalidates once saving was tried.
  const set = { shouldDirty: true, shouldValidate: form.formState.isSubmitted };

  return (
    <AddressFields
      idPrefix="order"
      value={draft}
      errors={fieldErrors}
      line1Ref={refs.shippingAddressRef}
      locationRefs={{ city: refs.cityButtonRef, zone: refs.zoneButtonRef, area: refs.areaButtonRef }}
      onLine1KeyDown={(event) => handleKeyDown(event, refs.cityButtonRef)}
      onChange={(next) => {
        const text: Array<[keyof AddressDraft, (typeof ORDER_ADDRESS_FIELDS)[keyof typeof ORDER_ADDRESS_FIELDS]]> = [
          ["countryCode", "shippingCountryCode"], ["line1", "shippingAddress"], ["line2", "shippingAddressLine2"],
          ["dependentLocality", "shippingDependentLocality"], ["locality", "shippingLocality"], ["adminArea", "shippingAdminArea"],
          ["postalCode", "shippingPostalCode"], ["company", "shippingCompany"],
        ];
        for (const [field, name] of text) {
          if (next[field] !== draft[field]) form.setValue(name, next[field] as string, set);
        }
        if (next.city !== draft.city) form.setValue("city", next.city ?? "", set);
        if (next.zone !== draft.zone) form.setValue("zone", next.zone ?? "", set);
        if (next.area !== draft.area) form.setValue("area", next.area ?? null, set);
        form.setValue("cityName", next.cityName);
        form.setValue("zoneName", next.zoneName);
        form.setValue("areaName", next.areaName || null);
      }}
    />
  );
}

/** Side column: Customer, Delivery address and Notes cards. */
export function CustomerInfoSection() {
  const { form, refs, handleKeyDown, addressRefused, isEdit, notifyCustomer, onNotifyCustomerChange } = useOrderForm();
  const t = useMessages(orderFormMessages);
  const place = useMessages(locationMessages);
  const [items, shippingMethodKind, skipAddressValidation, city, zone, area, customerEmail, customerPhone] = useWatch({
    control: form.control,
    name: ["items", "shippingMethodKind", "skipAddressValidation", "city", "zone", "area", "customerEmail", "customerPhone"],
  });
  // Pickup orders and orders of services have no delivery address (the phone stays required).
  const needsAddress = orderNeedsAddress({ items: items ?? [], shippingMethodKind });
  const noAddressReason = needsAddress
    ? null
    : shippingMethodKind === "pickup" ? t("pickupNoAddress") : t("noDeliveryNoAddress");
  const { canChoose, choose, match: returning } = useReturningCustomer();
  // A saved place that wasn't filled in is explained until the merchant chooses one there.
  const placeIssue = returning?.placeIssue && !{ city, zone, area }[returning.placeIssue.field] ? returning.placeIssue : null;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>{t("customer")}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {canChoose ? <ChooseCustomer onChoose={choose} /> : null}
          <FormField
            control={form.control}
            name="customerName"
            render={({ field, fieldState }) => (
              <Field label={t("name")} error={fieldState.error?.message}>
                <Input
                  {...field}
                  ref={(el) => {
                    field.ref(el);
                    refs.customerNameRef.current = el;
                  }}
                  onKeyDown={(e) => handleKeyDown(e, refs.customerPhoneRef)}
                />
              </Field>
            )}
          />
          <FormField
            control={form.control}
            name="customerPhone"
            render={({ field, fieldState }) => (
              <Field
                label={t("phone")}
                error={fieldState.error?.message}
                help={returning
                    ? isGuestRecord(returning.customer)
                      ? [
                          returning.customer.totalOrders === 1
                            ? t("phoneOrdersOne")
                            : t("phoneOrders", { count: returning.customer.totalOrders }),
                          returning.filled ? t("nameFromLatestOrder") : null,
                        ].filter(Boolean).join(" ")
                      : [
                          returning.customer.totalOrders === 0
                            ? t("savedCustomerNoOrders")
                            : returning.customer.totalOrders === 1
                              ? t("returningCustomerOne")
                              : t("returningCustomer", { count: returning.customer.totalOrders }),
                          // Filled from the customer record and its default address, never from an order.
                          returning.filled ? t("filledFromCustomer") : null,
                        ].filter(Boolean).join(" ")
                    // Who uses the number follows how the order is fulfilled.
                    : t(needsAddress ? "phoneHelp" : shippingMethodKind === "pickup" ? "phoneHelpPickup" : "phoneHelpNoDelivery")}
              >
                <AdminPhoneInput
                  ref={(el) => {
                    field.ref(el);
                    refs.customerPhoneRef.current = el;
                  }}
                  name={field.name}
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  onKeyDown={(e: React.KeyboardEvent) => handleKeyDown(e, refs.customerEmailRef)}
                />
              </Field>
            )}
          />
          <FormField
            control={form.control}
            name="customerEmail"
            render={({ field, fieldState }) => (
              <Field label={t("email")} error={fieldState.error?.message}>
                <Input
                  type="email"
                  {...field}
                  value={field.value || ""}
                  onChange={(e) => field.onChange(e.target.value || null)}
                  ref={(el) => {
                    field.ref(el);
                    refs.customerEmailRef.current = el;
                  }}
                  onKeyDown={(e) => handleKeyDown(e, refs.shippingAddressRef)}
                />
              </Field>
            )}
          />
          {/* An edit asks in its review instead. */}
          {!isEdit && (customerEmail || customerPhone) ? (
            <label className="flex items-start gap-3 text-body">
              <Checkbox checked={notifyCustomer} onCheckedChange={(checked) => onNotifyCustomerChange?.(checked === true)} className="mt-0.5" />
              <span>{t("notifyCreated")}</span>
            </label>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("deliveryAddress")}</CardTitle>
        </CardHeader>
        {noAddressReason ? (
          <CardContent>
            <p className="text-body text-muted-foreground">{noAddressReason}</p>
          </CardContent>
        ) : (
        <CardContent className="space-y-4">
          {placeIssue ? (
            <Alert variant="warning" role="note">
              <AlertDescription>
                {placeIssue.reason === "inactive"
                  ? t("savedPlaceInactive", { field: place(placeIssue.field), name: placeIssue.name ?? "" })
                  : t("savedPlaceMissing", { field: place(placeIssue.field) })}
              </AlertDescription>
            </Alert>
          ) : null}
          <OrderAddressFields />
          {addressRefused || skipAddressValidation ? (
            <SkipAddressValidation
              id="order-address-skip"
              checked={skipAddressValidation ?? false}
              onCheckedChange={(checked) => form.setValue("skipAddressValidation", checked, { shouldDirty: true })}
            />
          ) : null}
        </CardContent>
        )}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("notes")}</CardTitle>
        </CardHeader>
        <CardContent>
          <FormField
            control={form.control}
            name="notes"
            render={({ field, fieldState }) => (
              <Field error={fieldState.error?.message}>
                <Textarea
                  rows={3}
                  aria-label={t("notes")}
                  {...field}
                  value={field.value || ""}
                  // Cleared notes are "none" again, so undoing a note clears the save bar.
                  onChange={(e) => field.onChange(e.target.value || null)}
                  ref={(el) => {
                    field.ref(el);
                    refs.notesRef.current = el;
                  }}
                  onKeyDown={(e) => handleKeyDown(e, refs.productSearchInputRef)}
                />
              </Field>
            )}
          />
        </CardContent>
      </Card>
    </>
  );
}

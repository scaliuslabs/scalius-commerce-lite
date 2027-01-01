import { presenceKey } from "~/lib/realtime/store";
import { getStoreRegion } from "~/lib/store-time-zone";
import { Suspense, useState } from "react";
import { Lock } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { formatPhone } from "~/lib/phone-display";
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useNavigate } from "@tanstack/react-router";
import { useForm, useWatch } from "react-hook-form";
import { postApiV1AdminCustomers, putApiV1AdminCustomersById } from "@scalius/api-client/sdk";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { FormField } from "../ui/form";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { CustomerActivity } from "./CustomerActivity";
import { AddressFields, SkipAddressValidation, useAddressErrors } from "./address/AddressFields";
import {
  emptyAddressDraft,
  isAddressDraftEmpty,
  postalAddressDraftInput,
  readAddressProblems,
  type AddressProblem,
} from "./address/address-draft";
import { CustomerAddressesCard } from "./customers/CustomerAddressesCard";
import { FormContainer } from "@/components/admin/shared/FormContainer";
import { AdminPhoneInput, normalizeAdminPhone } from "@/components/admin/shared/AdminPhoneInput";
import { apiData, type ApiBody, type ApiResult } from "@/lib/api";
import { customerFormSchema, type CustomerFormValues } from "@/lib/customer-form-schema";
import { customerQueryOptions, type CustomerDto } from "@/lib/api-query-options/customers";
import { useEntityFormSubmit } from "@/hooks/use-entity-form-submit";
import { queryKeys } from "@/lib/query-keys";
import { usePermissions } from "@/contexts/PermissionContext";
import { formatDateTime, useMessages } from "~/i18n";
import { customerPageMessages } from "~/i18n/customer-page";
import { customerAddressesMessages } from "~/i18n/customer-addresses";
import { customerTitle, type CustomerTitleInput } from "~/lib/customer-title";
import { isCustomerSignInChanged, readCustomerPhoneConflict, readCustomerSignInRefusal, type CustomerPhoneConflict } from "~/lib/admin-api-conflicts";
import { CustomerTrashNotice, type TrashedCustomer } from "./CustomerTrashNotice";
import { LazyCustomFieldsCard } from "./custom-fields/LazyCustomFieldsCard";
import { AppActionsMenu } from "./apps/ui/AppActionsMenu";
import { AppResourceCards } from "./apps/ui/AppResourceCards";
import { RelatedObjectsCard } from "./objects/RelatedObjectsCard";
import type { RelatedObjectRecord } from "@scalius/shared/plugins/objects";
import { UnconfirmedPhone } from "./customers/UnconfirmedPhone";
import { shownText } from "~/lib/erased-text";
import { Field, ReadOnlyValue } from "~/components/ui/field";
import { Page } from "~/components/admin/resource/Page";
import { MerchantError } from "~/lib/merchant-error";
import { SaveConflict } from "~/components/admin/shared/save-errors";
import { lazy } from "~/lib/lazy";

// A saved customer's side cards (marketing consent, saved payment methods, tax
// exemption, custom data, erase) each load their own data, so they download just
// after the page: a new customer's form and the history column render without them.
const CustomerMarketingCard = lazy(() => import("./customers/CustomerMarketingCard").then((module) => ({ default: module.CustomerMarketingCard })));
const CustomerPaymentMethodsCard = lazy(() => import("./customers/CustomerPaymentMethodsCard").then((module) => ({ default: module.CustomerPaymentMethodsCard })));
const CustomerTagsCard = lazy(() => import("./customers/CustomerTagsCard").then((module) => ({ default: module.CustomerTagsCard })));
const CustomerTaxExemptionCard = lazy(() => import("./customers/CustomerTaxExemptionCard").then((module) => ({ default: module.CustomerTaxExemptionCard })));
const CustomerEraseCard = lazy(() => import("./customers/CustomerEraseCard").then((module) => ({ default: module.CustomerEraseCard })));
const ResetSignInDialog = lazy(() => import("./customers/ResetSignInDialog").then((module) => ({ default: module.ResetSignInDialog })));

interface CustomerFormProps {
  defaultValues?: Partial<CustomerFormValues>;
  isEdit?: boolean;
  /**
   * The saved record being edited: titles the page (a guest record by its
   * phone), says if it's in Trash and carries its tags.
   */
  record?: CustomerTitleInput & TrashedCustomer & {
    relatedObjects?: RelatedObjectRecord[];
    deletedAt: unknown;
    tags?: readonly string[];
    taxExempt?: boolean;
    taxExemptionId?: string | null;
    addresses?: CustomerDto["addresses"];
    /** How the account signs in: a proven contact changes only by a sign-in reset. */
    signIn?: CustomerDto["signIn"];
    /** The number may be somebody else's until staff confirm or change it. */
    phoneUnconfirmed?: boolean;
  };
}

/** A contact the customer signs in with: shown, never edited here (a sign-in reset changes it). */
function SignInContact({ label, value }: { label: string; value: string | null | undefined }) {
  const t = useMessages(customerPageMessages);
  return (
    <ReadOnlyValue
      label={label}
      value={value ? (
        <span className="inline-flex items-center gap-2">
          <Lock aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          {value}
        </span>
      ) : null}
      help={t("signInLocked")}
    />
  );
}

/** Under the phone field after a save: links the customer that already uses the number. */
export function PhoneUsedBy({ customer }: { customer: CustomerPhoneConflict }) {
  const t = useMessages(customerPageMessages);
  const [before, after] = t("phoneUsedBy").split("{name}");
  return (
    <p className="text-body">
      {before}
      <Link to="/admin/customers/$customerId/edit" params={{ customerId: customer.id }} className="text-link hover:underline">
        {customerTitle(customer, t).title}
      </Link>
      {after}
    </p>
  );
}

function toCustomerInput(values: CustomerFormValues): ApiBody<typeof postApiV1AdminCustomers> {
  return {
    name: values.name,
    email: values.email,
    // Empty: a customer without a phone (a new one only; a saved phone stays).
    phone: values.phone || null,
  };
}

/**
 * The contact fields the merchant changed, and only those: the customer has no
 * revision, so a field this form did not touch is never sent, and a
 * colleague's change to it (seen by a live refresh or not) is never written back.
 */
export function toCustomerUpdate(
  values: CustomerFormValues,
  changed: Partial<Record<keyof CustomerFormValues, unknown>>,
): ApiBody<typeof putApiV1AdminCustomersById> {
  return {
    ...(changed.name ? { name: values.name } : {}),
    ...(changed.email ? { email: values.email } : {}),
    ...(changed.phone && values.phone ? { phone: values.phone } : {}),
  };
}

const CONTACT = ["name", "email", "phone"] as const;
type Contact = Partial<Pick<CustomerFormValues, (typeof CONTACT)[number]>>;

/**
 * Whether somebody else saved a field this form is about to write. A customer
 * has no revision the save could be refused by, so the form looks itself
 * before it writes, and asks as every other form does.
 */
export function savedMeanwhile(base: Contact, now: Contact, mine: Contact, changed: Partial<Record<keyof CustomerFormValues, unknown>>): boolean {
  return CONTACT.some((field) => {
    const [was, is, will] = [base, now, mine].map((contact) => contact[field] || null);
    return Boolean(changed[field]) && is !== was && is !== will;
  });
}

/**
 * A new customer: the contact and, when one was entered, the first address
 * (null when it has no first line yet, which every address needs).
 */
function toNewCustomerInput(values: CustomerFormValues): ApiBody<typeof postApiV1AdminCustomers> | null {
  const draft = values.address && !isAddressDraftEmpty(values.address) ? values.address : null;
  const address = draft ? postalAddressDraftInput(draft) : null;
  if (draft && !address) return null;
  return {
    ...toCustomerInput(values),
    address,
    ...(address && values.skipAddressValidation ? { skipAddressValidation: true } : {}),
  };
}

/**
 * The one customer page: contact and the address book on the side, orders
 * and the change log in the main column. Viewing needs customers.view; saving needs
 * customers.edit (or .create for a new customer); orders need view_history.
 */
export function CustomerForm({ defaultValues, isEdit = false, record }: CustomerFormProps) {
  const t = useMessages(customerPageMessages);
  const ta = useMessages(customerAddressesMessages);
  const navigate = useNavigate();
  const { hasPermission, isSuperAdmin } = usePermissions();
  const canCreate = hasPermission(PERMISSIONS.CUSTOMERS_CREATE);
  // A deleted record (in Trash, or merged into an account) opens read-only.
  const trashed = isEdit && Boolean(record?.deletedAt);
  // Erased personal data: read-only for good. A Super Admin may erase any other record
  // except one merged into an account (it is erased through that account).
  const erased = isEdit && Boolean(record?.erasedAt);
  const canErase = isEdit && isSuperAdmin && !erased && !record?.mergedInto;
  const canSave = !trashed && (isEdit ? hasPermission(PERMISSIONS.CUSTOMERS_EDIT) : canCreate);
  const canViewHistory = isEdit && hasPermission(PERMISSIONS.CUSTOMERS_VIEW_HISTORY);
  // How the account signs in: a proven phone or email is locked; only a sign-in reset changes it.
  const signIn = isEdit && record?.kind === "account" && !erased ? record.signIn : undefined;
  const canResetSignIn = Boolean(signIn) && !trashed && hasPermission(PERMISSIONS.CUSTOMERS_RESET_SIGN_IN);
  // The recovery contact reaches the account only until it expires and while it proves nothing else.
  const recovery = signIn?.recovery && !signIn.phoneProven && !signIn.emailProven && signIn.recovery.expiresAt * 1000 > Date.now()
    ? signIn.recovery
    : null;
  const [resetOpen, setResetOpen] = useState(false);
  const queryClient = useQueryClient();
  const [phoneConflict, setPhoneConflict] = useState<CustomerPhoneConflict | null>(null);
  const [addressProblems, setAddressProblems] = useState<AddressProblem[] | null>(null);
  const form = useForm<CustomerFormValues>({
    resolver: zodResolver(customerFormSchema),
    mode: "onChange",
    defaultValues: {
      name: "",
      email: null,
      ...(isEdit ? {} : { address: emptyAddressDraft() }),
      ...defaultValues,
      phone: normalizeAdminPhone(defaultValues?.phone ?? ""),
    },
  });

  // A saved phone can be changed, never removed; a new or phoneless customer may leave it empty.
  const phoneRequired = isEdit && Boolean(record?.phone);
  const savedPhone = defaultValues?.phone;
  const address = useWatch({ control: form.control, name: "address" });
  const skipAddressValidation = useWatch({ control: form.control, name: "skipAddressValidation" }) ?? false;
  const addressErrors = useAddressErrors(addressProblems, address?.countryCode ?? getStoreRegion());

  const savedNow = async (id: string): Promise<CustomerFormValues> => {
    const now = await queryClient.fetchQuery({ ...customerQueryOptions(id), staleTime: 0 });
    return { id, name: now.name, email: now.email, phone: normalizeAdminPhone(now.phone ?? "") };
  };
  const { isSubmitting, handleSubmit: submitEntity } = useEntityFormSubmit<CustomerFormValues>({
    isEdit,
    entityId: defaultValues?.id,
    createFn: async (data) => {
      const body = toNewCustomerInput(data);
      if (!body) {
        setAddressProblems([{ field: "line1", code: "required" }]);
        throw new MerchantError(ta("addressInvalid"));
      }
      return (await apiData(postApiV1AdminCustomers({ body }))).customer;
    },
    updateFn: async (data) => {
      const { defaultValues: base, dirtyFields } = form.formState;
      if (savedMeanwhile(base ?? {}, await savedNow(data.id), data, dirtyFields)) throw new SaveConflict(t("changedMeanwhile"));
      return apiData(putApiV1AdminCustomersById({ path: { id: data.id }, body: toCustomerUpdate(data, dirtyFields) }));
    },
    invalidateKeys: [queryKeys.customers.all, queryKeys.dashboard.all],
    onSuccess: (result) => {
      const id = (result as Partial<ApiResult<typeof postApiV1AdminCustomers>["customer"]>).id;
      if (!isEdit && id) {
        void navigate({ to: "/admin/customers/$customerId/edit", params: { customerId: id }, replace: true });
      }
    },
    onError: (error) => {
      const refused = readAddressProblems(error);
      if (refused) {
        setAddressProblems(refused);
        return ta("addressInvalid");
      }
      const signInRefusal = readCustomerSignInRefusal(error);
      if (signInRefusal?.reason === "contact_is_sign_in") {
        // The contact was proven since this page loaded: keep the saved one, and reload so it shows locked.
        form.resetField(signInRefusal.field);
        if (defaultValues?.id) void queryClient.invalidateQueries({ queryKey: queryKeys.customers.detail(defaultValues.id) });
        return t(signInRefusal.field === "phone" ? "contactIsSignInPhone" : "contactIsSignInEmail");
      }
      if (isCustomerSignInChanged(error)) {
        // A sign-in, proof or reset landed after this page read the customer: reload what it holds now.
        if (defaultValues?.id) void queryClient.invalidateQueries({ queryKey: queryKeys.customers.detail(defaultValues.id) });
        return t("signInChanged");
      }
      const conflict = readCustomerPhoneConflict(error);
      if (!conflict) return undefined;
      setPhoneConflict(conflict);
      form.setError("phone", { type: "server", message: t("phoneTaken") });
      return t("phoneTaken");
    },
  });

  const details = (
    <>
      <Card>
        <CardHeader>
          <CardTitle>{t("contact")}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <FormField
            control={form.control}
            name="name"
            render={({ field, fieldState }) => canSave ? (
              <Field label={t("name")} help={record?.kind === "guest" ? t("guestNameHint") : undefined} error={fieldState.error?.message}>
                <Input required autoComplete="off" {...field} />
              </Field>
            ) : (
              <ReadOnlyValue label={t("name")} value={shownText(defaultValues?.name, t("erasedValue"))} help={record?.kind === "guest" && !erased ? t("guestNameHint") : undefined} />
            )}
          />
          <FormField
            control={form.control}
            name="phone"
            render={({ field, fieldState }) => signIn?.phoneProven || recovery?.method === "phone" ? (
              <SignInContact label={t("phone")} value={savedPhone ? formatPhone(savedPhone) : null} />
            ) : canSave ? (
              <div className="flex flex-col gap-2">
                <Field label={t("phone")} help={phoneRequired ? undefined : t("phoneOptionalHint")} error={fieldState.error?.message}>
                  <AdminPhoneInput
                    value={field.value}
                    onChange={(value) => {
                      setPhoneConflict(null);
                      field.onChange(value);
                    }}
                    required={phoneRequired}
                  />
                </Field>
                {phoneConflict ? <PhoneUsedBy customer={phoneConflict} /> : null}
                {isEdit && record?.phoneUnconfirmed && defaultValues?.id ? <UnconfirmedPhone customerId={defaultValues.id} /> : null}
              </div>
            ) : (
              <ReadOnlyValue label={t("phone")} value={savedPhone ? formatPhone(savedPhone) : null} />
            )}
          />
          <FormField
            control={form.control}
            name="email"
            render={({ field, fieldState }) => signIn?.emailProven || recovery?.method === "email" ? (
              <SignInContact label={t("email")} value={defaultValues?.email} />
            ) : canSave ? (
              <Field label={t("email")} error={fieldState.error?.message}>
                {/* Email is optional: clearing it removes it. */}
                <Input
                  type="email"
                  {...field}
                  value={field.value || ""}
                  onChange={(event) => field.onChange(event.target.value.trim() ? event.target.value : null)}
                />
              </Field>
            ) : (
              <ReadOnlyValue label={t("email")} value={defaultValues?.email} />
            )}
          />
          {recovery || canResetSignIn ? (
            <div className="flex flex-col items-start gap-3 border-t pt-4">
              {recovery ? (
                <p className="text-body text-muted-foreground">
                  {t(recovery.method === "phone" ? "signInRecoveryPhone" : "signInRecoveryEmail", {
                    date: formatDateTime(new Date(recovery.expiresAt * 1000), { dateStyle: "medium", timeStyle: "short" }),
                  })}
                </p>
              ) : null}
              {canResetSignIn ? (
                <Button type="button" variant="outline" onClick={() => setResetOpen(true)}>{t("resetSignIn")}</Button>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>
      {canResetSignIn && defaultValues?.id && record ? (
        <Suspense fallback={null}>
          <ResetSignInDialog
            customerId={defaultValues.id}
            name={customerTitle(record, t).title}
            phone={savedPhone || null}
            email={defaultValues.email ?? null}
            open={resetOpen}
            onOpenChange={setResetOpen}
            // The reset saved this contact: the field shows it as saved, not as an unsaved edit.
            onReset={(contact) => {
              if ("phone" in contact) form.resetField("phone", { defaultValue: normalizeAdminPhone(contact.phone) });
              else form.resetField("email", { defaultValue: contact.email });
            }}
          />
        </Suspense>
      ) : null}
      {isEdit && defaultValues?.id ? (
        <CustomerAddressesCard customerId={defaultValues.id} addresses={record?.addresses ?? []} canEdit={canSave} />
      ) : canSave && address ? (
        <Card>
          <CardHeader>
            <CardTitle>{ta("firstAddress")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-body text-muted-foreground">{ta("firstAddressHelp")}</p>
            <AddressFields
              idPrefix="new-customer-address"
              value={address}
              onChange={(next) => form.setValue("address", next, { shouldDirty: true })}
              errors={addressErrors}
              showRecipient
            />
            {addressProblems ? (
              <SkipAddressValidation
                id="new-customer-address-skip"
                checked={skipAddressValidation}
                onCheckedChange={(checked) => form.setValue("skipAddressValidation", checked, { shouldDirty: true })}
              />
            ) : null}
          </CardContent>
        </Card>
      ) : null}
      {isEdit && defaultValues?.id && !trashed ? (
        <>
          <Suspense fallback={null}>
            <CustomerMarketingCard customerId={defaultValues.id} canEdit={canSave} />
          </Suspense>
          <Suspense fallback={null}>
            <CustomerPaymentMethodsCard customerId={defaultValues.id} canEdit={canSave} />
          </Suspense>
          <Suspense fallback={null}>
            <CustomerTagsCard customerId={defaultValues.id} tags={record?.tags ?? []} canEdit={canSave} />
          </Suspense>
          <Suspense fallback={null}>
            <CustomerTaxExemptionCard
              customerId={defaultValues.id}
              taxExempt={record?.taxExempt ?? false}
              taxExemptionId={record?.taxExemptionId ?? null}
              canEdit={canSave}
            />
          </Suspense>
          <LazyCustomFieldsCard ownerType="customer" ownerId={defaultValues.id} canEdit={canSave} />
          <RelatedObjectsCard records={record?.relatedObjects} />
        </>
      ) : null}
      {isEdit && defaultValues?.id && !trashed ? (
        <fieldset disabled={!canSave} className="min-w-0 empty:hidden"><AppResourceCards target="customer" id={defaultValues.id} /></fieldset>
      ) : null}
      {canErase && defaultValues?.id && record ? (
        <Suspense fallback={null}><CustomerEraseCard customerId={defaultValues.id} name={customerTitle(record, t).title} /></Suspense>
      ) : null}
    </>
  );

  return (
    <FormContainer
      heading={isEdit ? (record ? customerTitle(record, t).title : t("customer")) : t("newCustomer")}
      unsavedLabel={isEdit ? undefined : t("unsavedCustomer")}
      savedMessage={t(isEdit ? "customerSaved" : "customerCreated")}
      actions={isEdit && defaultValues?.id && !trashed ? (
        <>
          {/* Shopify's Create order: the order form starts with this customer's contact. */}
          {hasPermission(PERMISSIONS.ORDERS_CREATE) ? (
            <Button asChild variant="outline">
              <Link to="/admin/orders/new" search={{ customerId: defaultValues.id }}>{t("createOrder")}</Link>
            </Button>
          ) : null}
          <AppActionsMenu target="customer" id={defaultValues.id} />
        </>
      ) : undefined}
      isSubmitting={isSubmitting}
      backUrl="/admin/customers"
      presenceKey={defaultValues?.id ? presenceKey("customer", defaultValues.id) : null}
      canSave={canSave}
      disableFieldsWhenReadOnly={false}
      form={form}
      latest={isEdit && defaultValues?.id ? () => savedNow(defaultValues.id!) : undefined}
      onSave={submitEntity}
      readOnlyNotice={trashed && record ? (
        <CustomerTrashNotice customer={record} canRestore={hasPermission(PERMISSIONS.CUSTOMERS_DELETE)} />
      ) : undefined}
    >
      {canViewHistory && defaultValues?.id ? (
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="min-w-0 space-y-4 lg:col-span-2">
            <CustomerActivity customerId={defaultValues.id} />
          </div>
          <div className="min-w-0 space-y-4">{details}</div>
        </div>
      ) : (
        <Page width="task" className="space-y-4">{details}</Page>
      )}
    </FormContainer>
  );
}

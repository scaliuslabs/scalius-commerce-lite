import { getStoreRegion } from "~/lib/store-time-zone";
import { addressCountry } from "@scalius/shared/place-fields";
import { LazyCreateDraft } from "./shared/LazyCreateDraft";
import React, { useEffect } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useWatch } from "react-hook-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FieldErrors } from "react-hook-form";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { useFormWithRefusals } from "~/lib/input-refusals";
import { Form } from "@/components/ui/form";
import { PageHeader } from "@/components/admin/resource/PageHeader";
import { ReadOnlyNotice } from "@/components/admin/resource/ReadOnlyNotice";
import {
  SaveBarProvider,
  SaveConflict,
  SaveErrorBanner,
  SaveNeedsFixes,
  SaveNotCompleted,
  useSaveBar,
  useSaveScope,
} from "./shared/SaveBar";
import { useCreateOrder } from "@/lib/api-mutations/order-forms";
import {
  postApiV1AdminOrdersQuote,
  type postApiV1AdminOrders,
} from "@scalius/api-client/sdk";
import { apiData, type ApiBody, type ApiResult } from "@/lib/api";
import {
  orderChannelSourceInput,
  orderFormSchema,
  type OrderFormInput,
  type OrderFormValues,
  type OrderFormProps,
} from "./order-form/types";
import { OrderFormProvider } from "./order-form/OrderFormContext";
import { CustomerInfoSection, ORDER_ADDRESS_IDS } from "./order-form/CustomerInfoSection";
import { MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import { OrderItemsSection } from "./order-form/OrderItemsSection";
import { SummarySection } from "./order-form/SummarySection";
import { PRODUCT_SEARCH_INPUT_ID } from "./order-form/ProductSearch";
import { orderLineQuantityId } from "./order-form/OrderItemsTable";
import { useOrderActionPermissions } from "@/hooks/use-order-action-permissions";
import {
  clearAdminOrderRequestKey,
  getOrCreateAdminOrderRequestKey,
  rememberSubmittedAdminOrderRequestKey,
  replaceSubmittedAdminOrderRequestKey,
} from "./order-form/create-order-request-key";
import { executeManualOrderCreateWithRecovery } from "./order-form/manual-order-create-recovery";
import { takeOrderPrefill } from "./order-form/order-prefill";
import { restoreOrderLines } from "./order-form/order-line";
import { normalizeAdminPhone } from "./shared/AdminPhoneInput";
import { orderNeedsAddress } from "./order-form/order-line-properties";
import { useDebounce } from "@/hooks/use-debounce";
import { queryKeys } from "@/lib/query-keys";
import { getServerFnError } from "@/lib/api-mutations/shared";
import { readAdminApiErrorCode } from "@/lib/admin-api-error";
import { isAdminApiRetryableReadError, readCheckoutRuleErrors, readManualOrderDiscountLimitError, readManualOrderItemIssues } from "@/lib/manual-order-errors";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { typedMinor } from "~/lib/typed-money";
import { useOrderCurrency } from "~/hooks/use-order-currency";
import { orderMoneyInput } from "./order-form/order-money";
import {
  calculateManualOrderDiscountLimit,
  resolveManualOrderDiscountGuidance,
} from "./order-form/manual-order-discount";
import { translate, useMessages } from "@/i18n";
import { orderFormMessages } from "@/i18n/order-form";
import { orderToastMessages } from "@/i18n/order-toasts";
import { matchesShortcut } from "./layout/shortcuts";
import { addressProblemMessages, useAddressErrors } from "./address/AddressFields";
import {
  emptyAddressDraft,
  orderBillingInput,
  readAddressProblems,
  readBillingAddressProblems,
  type AddressDraft,
  type AddressProblem,
  usesLocationPicker,
} from "./address/address-draft";
import { BillingSection } from "./order-form/BillingSection";
import { formProblems, useFormDirty } from "./shared/use-form-save-bar";
import { addressMessages } from "@/i18n/address";
import { locationMessages } from "@/i18n/location";
import { addressRulesQueryOptions } from "@/lib/api-query-options/address-rules";
import { Page } from "~/components/admin/resource/Page";
import { sameFormValue } from "~/lib/form-values";

type CreateOrderInput = ApiBody<typeof postApiV1AdminOrders>;

/** Fields in page order (products, payment, then the side column) for focusing the first error. */
const FIELD_ORDER = [
  "items",
  "shippingCharge",
  "discountAmount",
  "customerName",
  "customerPhone",
  "customerEmail",
  "shippingCountryCode",
  "shippingAddress",
  "shippingAddressLine2",
  "shippingDependentLocality",
  "shippingLocality",
  "shippingAdminArea",
  "shippingPostalCode",
  "city",
  "zone",
  "area",
  "notes",
  "sourceName",
] as const;

const orNull = (value: string | undefined) => value?.trim() || null;

/** An amount still being typed, in minor units of `currencyCode`; NaN while it is not one an order can hold. */
function draftMinor(amount: number, currencyCode: string): number {
  try {
    return typedMinor(amount, currencyCode);
  } catch {
    return Number.NaN;
  }
}

/**
 * No address is sent for a pickup order or one with nothing physical (the
 * server stores none). A Bangladesh address sends its street line and
 * City/Thana/Area ids, as before; another country its canonical fields.
 */
function toOrderAddressInput(values: OrderFormValues) {
  if (!orderNeedsAddress(values)) {
    return { shippingAddress: null, city: null, zone: null, area: null, areaName: null };
  }
  const skip = values.skipAddressValidation ? { skipAddressValidation: true } : {};
  const country = addressCountry(values.shippingCountryCode);
  if (!usesLocationPicker(country)) {
    return {
      shippingCountryCode: country,
      shippingAddress: values.shippingAddress,
      shippingAddressLine2: orNull(values.shippingAddressLine2),
      shippingDependentLocality: orNull(values.shippingDependentLocality),
      shippingLocality: orNull(values.shippingLocality),
      shippingAdminArea: orNull(values.shippingAdminArea),
      shippingPostalCode: orNull(values.shippingPostalCode),
      shippingCompany: orNull(values.shippingCompany),
      city: null,
      zone: null,
      area: null,
      ...skip,
    };
  }
  return {
    shippingAddress: values.shippingAddress,
    city: values.city,
    zone: values.zone,
    area: values.area,
    cityName: values.cityName ?? undefined,
    zoneName: values.zoneName ?? undefined,
    areaName: values.areaName ?? null,
    ...skip,
  };
}

function toOrderBaseContentInput(values: OrderFormValues, currencyCode: string) {
  return {
    customerName: values.customerName,
    customerPhone: values.customerPhone,
    customerEmail: values.customerEmail,
    ...toOrderAddressInput(values),
    notes: values.notes,
    ...orderMoneyInput(values, currencyCode),
  };
}

/** A line's buyer inputs, when it has any. */
const lineProperties = (item: { properties?: OrderFormValues["items"][number]["properties"] }) => item.properties?.length ? { properties: item.properties } : {};

/**
 * The new order's billing address: "same as delivery" (or a separate one)
 * when it ships; otherwise only what staff entered (none while the draft
 * still equals the one the form started with).
 */
function toOrderBillingInput(values: OrderFormValues, initialBilling: AddressDraft | undefined) {
  const draft = values.billing ?? emptyAddressDraft();
  if (orderNeedsAddress(values)) return orderBillingInput(draft, values.billingSameAsShipping ?? true);
  return billingEntered(draft, initialBilling) ? orderBillingInput(draft, false) : {};
}

/** Staff changed the billing draft from the one the form started with. */
function billingEntered(draft: AddressDraft | undefined, initial: AddressDraft | undefined): boolean {
  if (!draft) return false;
  const start = initial ?? emptyAddressDraft(draft.countryCode);
  return (Object.keys(start) as Array<keyof AddressDraft>).some((key) => (draft[key] ?? null) !== (start[key] ?? null));
}

function toCreateOrderInput(values: OrderFormValues, requestKey: string, initialBilling: AddressDraft | undefined, currencyCode: string): CreateOrderInput {
  const channelSource = orderChannelSourceInput(values);
  return {
    requestKey,
    ...toOrderBaseContentInput(values, currencyCode),
    ...toOrderBillingInput(values, initialBilling),
    // The order keeps the method's name; a custom charge has none.
    ...(values.shippingMethodId ? { shippingMethodId: values.shippingMethodId } : {}),
    // Where a staff-created order came in (Facebook, walk-in, …); the server stores it as a slug.
    ...(channelSource ? { channelSource } : {}),
    // An invoice paid later: its days, or the store's net days when none is picked.
    ...(values.paymentMethod === "net_terms"
      ? { paymentMethod: "net_terms" as const, ...(values.paymentTermsDays ? { paymentTermsDays: values.paymentTermsDays } : {}) }
      : {}),
    // Already paid: placed as paid by its way of payment (`manual`), never an invoice; downloads and gift cards go out.
    ...(values.paymentMethod === "paid"
      ? { paid: { via: values.paidVia ?? "cash", reference: values.paidReference?.trim() || null } }
      : {}),
    items: values.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
      ...lineProperties(item),
    })),
    ...answeredAttributes(values.attributes),
  };
}

/** The apps' answers staff gave, without the empty ones; none: no `attributes`. */
function answeredAttributes(attributes: Record<string, string> | undefined): { attributes?: Record<string, string> } {
  const answered = Object.fromEntries(Object.entries(attributes ?? {}).filter(([, value]) => value !== ""));
  return Object.keys(answered).length > 0 ? { attributes: answered } : {};
}

/**
 * The manual order editor on the page's contextual save bar ("Unsaved order /
 * Discard / Save"), like Shopify's draft order page.
 */
export function OrderForm(props: OrderFormProps) {
  const t = useMessages(orderFormMessages);
  return (
    <SaveBarProvider unsavedLabel={t("unsavedOrder")} savedMessage={translate(orderToastMessages, "toast.orderCreated")}>
      <OrderEditor {...props} />
    </SaveBarProvider>
  );
}

function OrderEditor({ defaultValues, createSections }: OrderFormProps) {
  const t = useMessages(orderFormMessages);
  const navigate = useNavigate();
  const scope = useSaveScope();
  const { fmtIn, storeCurrencyCode: currencyCode } = useOrderCurrency();
  const fmt = React.useCallback((amount: number | string) => fmtIn(amount, currencyCode), [currencyCode, fmtIn]);
  const orderActions = useOrderActionPermissions();
  const canSave = orderActions.canCreateOrders;
  const createMutation = useCreateOrder();
  // One request per click: set before the request leaves, cleared on failure.
  const submitLock = React.useRef(false);
  // After a successful save the form only navigates away; nothing refetches.
  const [completed, setCompleted] = React.useState(false);
  // The API refused the address once: staff may then keep it, marked.
  const [addressRefused, setAddressRefused] = React.useState(false);
  // The API's refusal of the billing address. The address itself is a form field
  // (an edit changes it in the order's details dialog).
  const [billingProblems, setBillingProblems] = React.useState<AddressProblem[] | null>(null);
  const addressText = useMessages(addressMessages);
  const placeText = useMessages(locationMessages);
  const queryClient = useQueryClient();
  // On: a customer who gave an email expects to hear what they owe.
  const [notifyCustomer, setNotifyCustomer] = React.useState(true);
  const createRequestKey = React.useRef<string | null>(getOrCreateAdminOrderRequestKey());
  // The abandoned checkout this order completes ("Create order" from it): the order deletes its snapshot.
  const abandonedCheckoutId = React.useRef<string | null>(null);
  const form = useFormWithRefusals<OrderFormInput, unknown, OrderFormValues>({
    resolver: zodResolver(orderFormSchema),
    // Fields validate when the merchant leaves them, then as they fix them.
    mode: "onTouched",
    shouldFocusError: false,
    defaultValues: {
      customerName: "",
      customerEmail: null,
      shippingAddress: "",
      city: "",
      zone: "",
      area: null,
      notes: null,
      items: [],
      discountAmount: null,
      shippingCharge: 0,
      shippingMethodId: null,
      shippingMethodKind: null,
      sourceChoice: null,
      sourceName: "",
      paymentMethod: "cod",
      paymentTermsDays: null,
      billingSameAsShipping: true,
      shippingCountryCode: getStoreRegion(),
      billing: emptyAddressDraft(defaultValues?.shippingCountryCode),
      ...defaultValues,
      customerPhone: normalizeAdminPhone(defaultValues?.customerPhone ?? ""),
    },
  });
  const [
    quoteCity,
    quoteZone,
    quoteArea,
    quoteItems,
    quoteShipping,
    quoteDiscount,
    quoteMethodId,
    quoteMethodKind,
    quoteCountry,
    quotePaymentMethod,
    billingSameAsShipping,
    billingDraft,
    quoteAttributes,
  ] = useWatch({
    control: form.control,
    name: [
      "city",
      "zone",
      "area",
      "items",
      "shippingCharge",
      "discountAmount",
      "shippingMethodId",
      "shippingMethodKind",
      "shippingCountryCode",
      "paymentMethod",
      "billingSameAsShipping",
      "billing",
      "attributes",
    ],
  });
  const initialBilling = form.formState.defaultValues?.billing as AddressDraft | undefined;
  const billingErrors = useAddressErrors(billingProblems, billingDraft?.countryCode ?? getStoreRegion());
  // Bangladesh is taxed by City/Thana/Area; another country by its country (until tax regions).
  const abroad = Boolean(quoteCountry && quoteCountry !== "BD");
  const needsAddress = orderNeedsAddress({ items: quoteItems, shippingMethodKind: quoteMethodKind });
  const localTotals = React.useMemo(() => {
    const subtotal = quoteItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const shipping = Number(quoteShipping) || 0;
    const discount = Number(quoteDiscount) || 0;
    return { subtotal, shipping, discount, total: subtotal + shipping - discount };
  }, [quoteDiscount, quoteItems, quoteShipping]);
  const currencyDecimalPlaces = getDecimalPlaces(currencyCode);
  const typedDiscount = quoteDiscount == null ? null : Number(quoteDiscount);
  const quoteInput = React.useMemo(
    () => ({
      // A pickup or no-delivery order is taxed without a destination (store-wide rates only).
      ...(needsAddress && abroad ? { shippingCountryCode: quoteCountry } : {}),
      city: needsAddress && !abroad ? quoteCity : null,
      zone: needsAddress && !abroad ? quoteZone : null,
      area: needsAddress && !abroad ? quoteArea : null,
      items: quoteItems.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        ...lineProperties(item),
      })),
      // Minor units; an amount being typed that is not one yet (negative, too large) is NaN and asks for no quote.
      shippingMinor: draftMinor(Number(quoteShipping) || 0, currencyCode),
      discountMinor: typedDiscount == null ? null : draftMinor(typedDiscount, currencyCode),
      ...(quoteMethodId ? { shippingMethodId: quoteMethodId } : {}),
      // An invoice, or an order already paid (`manual`), need not be a cash amount
      // (cash on delivery collects whole taka), and may hold downloads and gift cards.
      ...(quotePaymentMethod === "net_terms" ? { paymentMethod: "net_terms" as const } : {}),
      ...(quotePaymentMethod === "paid" ? { paymentMethod: "manual" as const } : {}),
      // The apps' answers staff gave (App questions): their checkout rules check them, as at checkout.
      ...answeredAttributes(quoteAttributes),
      // A new order that ships nothing is taxed in the billing country staff entered.
      ...(!needsAddress && billingDraft && billingEntered(billingDraft, initialBilling) && billingDraft.countryCode
        ? {
          billingCountryCode: billingDraft.countryCode,
          billingAdminArea: billingDraft.adminArea.trim() || null,
          billingPostalCode: billingDraft.postalCode.trim() || null,
        }
        : {}),
    }),
    [abroad, billingDraft, currencyCode, initialBilling, needsAddress, quoteArea, quoteAttributes, quoteCity, quoteCountry, quoteItems, quoteMethodId, quotePaymentMethod, quoteShipping, quoteZone, typedDiscount],
  );
  const localDiscountLimit = React.useMemo(
    () => calculateManualOrderDiscountLimit(quoteItems, typedDiscount, currencyDecimalPlaces),
    [currencyDecimalPlaces, typedDiscount, quoteItems],
  );
  const debouncedQuoteInput = useDebounce(quoteInput, 350);
  const quoteInputIsCurrent =
    sameFormValue(quoteInput, debouncedQuoteInput);
  const hasQuotePrerequisites = (!needsAddress || abroad || Boolean(quoteInput.city && quoteInput.zone))
    && quoteInput.items.length > 0
    && quoteInput.items.every((item) => Boolean(item.variantId) && item.quantity >= 1 && item.quantity <= MAX_LINE_QUANTITY)
    && quoteInput.shippingMinor >= 0
    && (quoteInput.discountMinor ?? 0) >= 0;
  const canRequestQuote = hasQuotePrerequisites && quoteInputIsCurrent;
  const quoteQuery = useQuery({
    queryKey: [...queryKeys.orders.manualQuote(debouncedQuoteInput), "create"],
    queryFn: () => apiData(postApiV1AdminOrdersQuote({ body: debouncedQuoteInput })),
    // Never priced again after the save.
    enabled: canRequestQuote && !completed,
    retry: false,
    staleTime: 0,
  });
  const currentQuoteError = quoteInputIsCurrent ? quoteQuery.error : null;
  const authoritativeDiscountLimit = currentQuoteError
    ? readManualOrderDiscountLimitError(currentQuoteError)
    : null;
  // An installed app's rule refused the quote: the summary lists the app's messages.
  const ruleErrors = currentQuoteError ? readCheckoutRuleErrors(currentQuoteError) : null;
  // Lines the API refused (a download on a cash on delivery order, a SKU out of stock): said on each line.
  const itemIssues = currentQuoteError ? readManualOrderItemIssues(currentQuoteError) : null;
  const strayIssues = itemIssues?.filter((issue) => issue.index >= quoteItems.length) ?? [];
  const manualQuote = {
    data: quoteQuery.data ?? null,
    isCurrent: canRequestQuote && quoteQuery.isSuccess,
    isLoading: hasQuotePrerequisites && (!quoteInputIsCurrent || quoteQuery.isFetching),
    discountLimit: resolveManualOrderDiscountGuidance({
      discountAmount: typedDiscount,
      authoritativeErrorLimit: authoritativeDiscountLimit,
      successfulQuote: quoteInputIsCurrent && quoteQuery.isSuccess && quoteQuery.data
        ? quoteQuery.data
        : null,
      localLimit: localDiscountLimit,
      localCurrencyCode: currencyCode,
      localDecimalPlaces: currencyDecimalPlaces,
    }),
    ruleErrors,
    itemIssues,
    // A refusal is never invisible: one naming no row of the form is said here.
    errorMessage: currentQuoteError && !authoritativeDiscountLimit && !ruleErrors && (!itemIssues || strayIssues.length > 0)
      ? strayIssues.length > 0 ? [...new Set(strayIssues.map((issue) => issue.message))].join(" ") : getServerFnError(currentQuoteError, t("totalFailed"))
      : null,
    canRetry: currentQuoteError ? isAdminApiRetryableReadError(currentQuoteError) : false,
    retry: () => {
      void quoteQuery.refetch();
    },
  };

  const isSubmitting = createMutation.isPending || completed;
  // An abandoned checkout's "Create order" hands its details over once.
  const prefillMoney = React.useRef({ decimalPlaces: currencyDecimalPlaces, fmt });
  prefillMoney.current = { decimalPlaces: currencyDecimalPlaces, fmt };
  useEffect(() => {
    const prefill = takeOrderPrefill();
    if (!prefill) return;
    abandonedCheckoutId.current = prefill.abandonedCheckoutId ?? null;
    const set = { shouldDirty: true };
    // Names before ids: the place pickers label the buyer's choice with them.
    if (prefill.cityName) form.setValue("cityName", prefill.cityName);
    if (prefill.zoneName) form.setValue("zoneName", prefill.zoneName);
    if (prefill.areaName) form.setValue("areaName", prefill.areaName);
    for (const name of [
      "customerName", "shippingCountryCode", "shippingAddress", "shippingAddressLine2",
      "shippingDependentLocality", "shippingLocality", "shippingAdminArea", "shippingPostalCode", "city", "zone",
    ] as const) {
      if (prefill[name]) form.setValue(name, prefill[name], set);
    }
    if (prefill.customerPhone) form.setValue("customerPhone", normalizeAdminPhone(prefill.customerPhone), set);
    if (prefill.customerEmail) form.setValue("customerEmail", prefill.customerEmail, set);
    if (prefill.area) form.setValue("area", prefill.area, set);
    // The delivery the buyer saw at checkout, not a custom ৳0.
    if (prefill.shippingCharge !== null) {
      form.setValue("shippingCharge", prefill.shippingCharge, set);
      form.setValue("shippingMethodId", prefill.shippingMethodId, set);
    }
    if (prefill.items.length === 0) return;
    // The cart's lines go back as the picker adds them, at today's price: never ৳0, never a silent drop.
    // Not cancelled on cleanup: the prefill is taken once, so a re-run (Strict Mode) has nothing to restore.
    const { decimalPlaces, fmt: money } = prefillMoney.current;
    void restoreOrderLines(queryClient, prefill.items, 10 ** decimalPlaces).then(({ lines, missing, repriced }) => {
      if (lines.length > 0) form.setValue("items", [...form.getValues("items"), ...lines], { ...set, shouldValidate: true });
      if (missing.length > 0) toast.warning(t("prefillMissing", { count: missing.length, names: missing.join(", ") }));
      if (repriced.length > 0) {
        toast.info(t("prefillRepriced", { lines: repriced.map(({ name, price }) => `${name}: ${money(price)}`).join(", ") }));
      }
    });
  }, [form, queryClient, t]);

  // --- SUBMIT ---

  const focusFirstError = (errors: FieldErrors<OrderFormInput>) => {
    const first = FIELD_ORDER.find((name) => errors[name]);
    // A line whose quantity is over stock: focus that quantity, whose message says why.
    const line = Array.isArray(errors.items) ? errors.items.findIndex((item) => item?.quantity) : -1;
    if (first === "items" && line >= 0) document.getElementById(orderLineQuantityId(line))?.focus();
    else if (first === "items") document.getElementById(PRODUCT_SEARCH_INPUT_ID)?.focus();
    else if (first && first in ORDER_ADDRESS_IDS) document.getElementById(ORDER_ADDRESS_IDS[first as keyof typeof ORDER_ADDRESS_IDS])?.focus();
    else if (first) form.setFocus(first);
  };

  /** The API's refusal of the address, on its fields (worded with the country's labels). */
  const showAddressProblems = (problems: AddressProblem[], countryCode: string) => {
    const rules = countryCode === "BD" ? null : queryClient.getQueryData(addressRulesQueryOptions(countryCode).queryKey) ?? null;
    const messages = addressProblemMessages(problems, rules, addressText, placeText);
    const names = {
      countryCode: "shippingCountryCode", line1: "shippingAddress", line2: "shippingAddressLine2",
      dependentLocality: "shippingDependentLocality", locality: "shippingLocality", adminArea: "shippingAdminArea",
      postalCode: "shippingPostalCode", company: "shippingCompany", city: "city", zone: "zone", area: "area",
    } as const;
    for (const [field, message] of Object.entries(messages)) {
      const name = names[field as keyof typeof names];
      if (name && message) form.setError(name, { type: "server", message });
    }
    setAddressRefused(true);
    const first = FIELD_ORDER.find((name) => name in ORDER_ADDRESS_IDS && form.getFieldState(name).error);
    if (first) document.getElementById(ORDER_ADDRESS_IDS[first as keyof typeof ORDER_ADDRESS_IDS])?.focus();
  };

  /** Resolves once the order is saved; rejects (keeping the edits) when it isn't. */
  const saveValues = async (values: OrderFormValues): Promise<void> => {
    if (!manualQuote.isCurrent) {
      if (manualQuote.discountLimit?.exceeded) {
        form.setFocus("discountAmount");
        throw new SaveNotCompleted(t("fixDiscount"));
      }
      throw new SaveNotCompleted(manualQuote.ruleErrors
        ? t("appRulesTitle")
        : manualQuote.errorMessage ?? (manualQuote.itemIssues ? t("itemsRefused", { count: manualQuote.itemIssues.length }) : t("totalFailed")));
    }
    if (submitLock.current) throw new SaveNotCompleted(undefined, []);
    // The server stores the names of the places it validates; these only label the review.
    const enrichedValues: OrderFormValues = {
      ...values,
      cityName: values.cityName || undefined,
      zoneName: values.zoneName || undefined,
      areaName: values.area ? values.areaName ?? null : null,
    };

    submitLock.current = true;
    try {
      const requestKey = createRequestKey.current ?? getOrCreateAdminOrderRequestKey();
      createRequestKey.current = requestKey;
      // The total the summary shows: the order is created only at it (saveValues refused any save without a current quote).
      const reviewed = manualQuote.data as ApiResult<typeof postApiV1AdminOrdersQuote> | null;
      if (!reviewed) throw new SaveNotCompleted(t("totalFailed"));
      const result = await executeManualOrderCreateWithRecovery({
        requestKey,
        submit: (submittedRequestKey) => {
          rememberSubmittedAdminOrderRequestKey(submittedRequestKey);
          return createMutation.mutateAsync({
            ...toCreateOrderInput(enrichedValues, submittedRequestKey, initialBilling, currencyCode),
            ...(notifyCustomer && (enrichedValues.customerEmail || enrichedValues.customerPhone) ? { notifyCustomer: true } : {}),
            expectedTotalMinor: reviewed.totalMinor,
            ...(abandonedCheckoutId.current ? { abandonedCheckoutId: abandonedCheckoutId.current } : {}),
          });
        },
        replaceRequestKey: replaceSubmittedAdminOrderRequestKey,
      });
      createRequestKey.current = result.requestKey;
      if (result.outcome === "error" && readAdminApiErrorCode(result.error) === "manual_order_total_changed") {
        void quoteQuery.refetch();
        throw new SaveConflict(t("totalChanged"));
      }

      if (result.outcome === "created" || result.outcome === "open-existing") {
        clearAdminOrderRequestKey(result.requestKey);
        setCompleted(true);
        if (result.outcome === "open-existing") {
          toast.info(t("alreadyCreated"), { description: t("alreadyCreatedHint") });
        }
        void navigate({
          to: "/admin/orders/$orderId",
          params: {
            orderId: result.outcome === "created" ? result.order.id : result.orderId,
          },
        });
        return;
      }
      const problems = result.outcome === "error" ? readAddressProblems(result.error) : null;
      if (problems) {
        showAddressProblems(problems, addressCountry(enrichedValues.shippingCountryCode));
        throw new SaveNeedsFixes();
      }
      const billingRefusal = result.outcome === "error" ? readBillingAddressProblems(result.error) : null;
      if (billingRefusal) {
        setBillingProblems(billingRefusal);
        throw new SaveNeedsFixes();
      }
      throw result.outcome === "wait"
        // No answer yet whether the order was made: the same Save checks again, never twice.
        ? new SaveNotCompleted(t("stillCreating")).as("connection")
        : new SaveNotCompleted(getServerFnError(result.error, t("createFailed"))).because(result.error);
    } finally {
      submitLock.current = false;
    }
  };

  /** Validates what the form holds, then saves it. */
  const submit = () =>
    new Promise<void>((resolve, reject) => {
      let refused = false;
      void form.handleSubmit(
        (values) => saveValues(values).then(resolve, reject),
        (errors) => {
          focusFirstError(errors);
          refused = true;
        },
      // Once the form has marked its fields: Save names them.
      )().then(() => { if (refused) reject(new SaveNeedsFixes()); });
    });

  // Pressing Save while the total is being worked out waits for it, then saves the form as it is by then.
  const settled = React.useRef({ loading: manualQuote.isLoading, submit, waiting: [] as Array<() => void> });
  useEffect(() => {
    settled.current.loading = manualQuote.isLoading;
    settled.current.submit = submit;
    if (!manualQuote.isLoading) for (const resume of settled.current.waiting.splice(0)) resume();
  });
  /** The save bar's Save (and ⌘S, ⌘/Ctrl+Enter, Enter in a field). */
  const save = async () => {
    if (settled.current.loading) await new Promise<void>((resume) => settled.current.waiting.push(resume));
    return settled.current.submit();
  };

  const formDirty = useFormDirty(form);
  useSaveBar({
    // Every value compared with the loaded order (or the empty draft).
    dirty: formDirty,
    saving: isSubmitting,
    locked: !canSave,
    problems: formProblems(form.formState.errors),
    save,
    discard: () => {
      form.reset();
      setBillingProblems(null);
      // A new draft never reuses the discarded one's create request.
      if (createRequestKey.current) {
        clearAdminOrderRequestKey(createRequestKey.current);
        createRequestKey.current = getOrCreateAdminOrderRequestKey();
      }
    },
  });

  const saveFromPage = () => {
    if (scope?.dirty && !scope.busy && !isSubmitting) void scope.saveAll();
  };

  // Ctrl/Cmd+Enter saves through the save bar, like ⌘S.
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (matchesShortcut("submit", e) && scope?.dirty) {
        e.preventDefault();
        saveFromPage();
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  });

  return (
    <Page width="form">
      <PageHeader title={t("createOrder")} backTo="/admin/orders" />
      {canSave ? null : <ReadOnlyNotice />}
      <Form {...form}>
        <form
          method="post"
          onSubmit={(event) => {
            event.preventDefault();
            // React bubbles submits from portalled dialogs; only this form saves the page.
            if (event.target === event.currentTarget) saveFromPage();
          }}
          noValidate
          className="flex flex-col gap-4"
        >
          <SaveErrorBanner />
          {/* A new order's customer, items and addresses survive a reload or a closed tab. */}
          <LazyCreateDraft
            enabled={canSave}
            read={() => form.getValues()}
            restore={(values) => form.reset(values, { keepDefaultValues: true })}
          />
          <OrderFormProvider
            form={form}
            localTotals={localTotals}
            manualQuote={manualQuote}
            currencyCode={currencyCode}
            addressRefused={addressRefused}
            notifyCustomer={notifyCustomer}
            onNotifyCustomerChange={setNotifyCustomer}
          >
            <div className="grid gap-4 lg:grid-cols-3">
              <div className="min-w-0 space-y-4 lg:col-span-2">
                <OrderItemsSection />
                <SummarySection />
              </div>
              <div className="min-w-0 space-y-4">
                <CustomerInfoSection />
                <BillingSection
                  ships={needsAddress}
                  sameAsShipping={billingSameAsShipping ?? true}
                  onSameAsShippingChange={(checked) => form.setValue("billingSameAsShipping", checked, { shouldDirty: true })}
                  value={billingDraft ?? emptyAddressDraft()}
                  onChange={(draft) => form.setValue("billing", draft, { shouldDirty: true })}
                  errors={billingErrors}
                  disabled={isSubmitting}
                />
                {createSections}
              </div>
            </div>
          </OrderFormProvider>
        </form>
      </Form>
    </Page>
  );
}

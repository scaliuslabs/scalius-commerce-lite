import { Link } from "@tanstack/react-router";
import { LINE_ENTRY_WORD_KEYS } from "@scalius/shared/line-entry-words";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import {
  deleteApiV1AdminSettingsCheckoutLanguagesById,
  getApiV1AdminSettingsCheckoutLanguages,
  postApiV1AdminSettingsCheckoutLanguages,
  putApiV1AdminSettingsCheckoutLanguagesById,
  putApiV1AdminSettingsCustomerRequests,
} from "@scalius/api-client/sdk";
import {
  CUSTOMER_REQUEST_INTRO_MAX_LENGTH,
  type CustomerRequestPolicy,
} from "@scalius/core/modules/settings/browser";
import {
  getCheckoutLanguagePreset,
  moveCheckoutLanguageData,
} from "@scalius/shared/checkout-language";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { hasChanges } from "~/lib/form-values";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiData, type ApiResult } from "~/lib/api";
import {
  checkoutReadinessQuery,
  customerRequestsQuery,
  languagesQuery,
  policiesQuery,
} from "~/lib/api-query-options/settings-screens";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { settingsMessages } from "~/i18n/settings";
import { checkoutMessages } from "~/i18n/settings-checkout";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useSaveBar, problemsAt } from "../shared/SaveBar";
import { useCheckoutFlowForm } from "./checkout-flow-form";
import { SettingsLoadFailure } from "./SettingsLoadFailure";
import { SettingsCard, SettingsDialog, SettingsField, SettingsRow, SettingsCardLoading } from "./SettingsPage";
import { SettingsCheckbox } from "./SettingsCheckbox";
import { FieldRow } from "~/components/ui/field";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { standaloneLinkClassName } from "~/components/ui/link";
import { useCommand } from "~/lib/use-command";

type Language = ApiResult<typeof getApiV1AdminSettingsCheckoutLanguages>["languages"][number];
type FieldKey = "showOrderNotesField" | "showAreaField";

const TEXT_FIELDS = [
  "pageTitle",
  "checkoutSectionTitle",
  "customerNameLabel",
  "customerNamePlaceholder",
  "customerPhoneLabel",
  "customerPhonePlaceholder",
  "customerPhoneHelp",
  "customerEmailLabel",
  "customerEmailPlaceholder",
  "shippingAddressLabel",
  "shippingAddressPlaceholder",
  "cityLabel",
  "zoneLabel",
  "areaLabel",
  "placeOrderText",
  "processingText",
] as const;
/** Gift cards as a tender (Wave B §4.3): the payment step's field, chips, messages and amount due. */
export const GIFT_CARD_TEXT_FIELDS = [
  "giftCardTitleText",
  "giftCardCodeLabelText",
  "giftCardEnterCodeText",
  "giftCardApplyText",
  "giftCardApplyingText",
  "giftCardRemoveText",
  "giftCardAppliedText",
  "giftCardRemovedText",
  "giftCardUnusableText",
  "giftCardDuplicateText",
  "giftCardNotNeededText",
  "giftCardLimitText",
  "giftCardChangedText",
  "giftCardRateLimitedText",
  "giftCardUnavailableText",
  "giftCardLineText",
  "amountDueText",
  "paidWithGiftCardText",
  "paidWithGiftCardDescriptionText",
  "giftCardPayOnDeliveryText",
  "giftCardCheckoutStepText",
  "giftCardPaysText",
] as const;
/** Apps at checkout: an app the store relies on can't answer (checkout pauses), or an app's offer changed. */
export const APP_TEXT_FIELDS = ["checkoutAppUnavailableText", "checkoutAppOfferChangedText"] as const;
/** The card form and the card payment: what a buyer reads when the form fails, a field is wrong or the bank says no (never the card processor's own words). */
export const CARD_TEXT_FIELDS = [
  "cardFormFailedText",
  "keepsPaymentMethodText",
  "keepsPaymentMethodHelpText",
  "dueLaterText",
  "cardFormLoadingText",
  "cardDetailsIncompleteText",
  "cardNumberInvalidText",
  "cardExpiryInvalidText",
  "cardCvcInvalidText",
  "cardPostalCodeInvalidText",
  "cardDeclinedText",
  "cardAuthenticationFailedText",
  "cardPaymentFailedText",
] as const;
/** Starting a payment: it couldn't start, is still being prepared, or the browser blocked storage. */
export const PAYMENT_START_TEXT_FIELDS = [
  "paymentStartFailedText",
  "paymentPreparingText",
  "paymentRateExpiredText",
  "checkoutStorageBlockedText",
  "nothingToPayText",
  "nothingToPayDescriptionText",
] as const;
/** The order form posted without JavaScript, refused before the order is placed. */
export const ORDER_PROBLEM_TEXT_FIELDS = [
  "checkoutFieldsMissingText",
  "checkoutDeliveryChangedText",
  "cashOnDeliveryUnavailableText",
  "deliveryUnavailableText",
  "cartDeliveryUnavailableText",
  "cartPayLaterSignInText",
  "cartPayLaterNotOpenText",
  "paymentGiftCardOnlyText",
  "totalUpdatedForChoiceText",
] as const;
/** Delivery by shipping profile: a line that ships free, and a cart its options can't take (a weight or value limit). */
const DELIVERY_LIMIT_TEXT_FIELDS = [
  "cartLineShipsFreeText",
  "deliveryOverWeightText",
  "deliveryOverWeightNoneText",
  "deliveryItemsUnavailableText",
  "deliveryItemsUnavailableNoneText",
] as const;
/** The address app's suggestions, read out by screen readers. */
export const ADDRESS_SUGGESTION_TEXT_FIELDS = [
  "addressSuggestionText",
  "addressSuggestionsText",
  "addressFilledText",
] as const;
/** The platform's words on a cart or order line (line-entry-words.ts), in the receipt, emails and invoices too. */
const LINE_ENTRY_TEXT_FIELDS = LINE_ENTRY_WORD_KEYS;
/** The help under a gift card's recipient inputs on the product page (their labels are line words). */
const RECIPIENT_TEXT_FIELDS = ["recipientHelpText", "recipientEmailHelpText", "recipientPhoneHelpText"] as const;
/** The sentence groups after the apps group: each key has a label and a help line. */
const TEXT_GROUPS = [
  { id: "card", title: "cardTextTitle", help: "cardTextHelp", keys: CARD_TEXT_FIELDS },
  { id: "payment-start", title: "paymentStartTextTitle", help: "paymentStartTextHelp", keys: PAYMENT_START_TEXT_FIELDS },
  { id: "order-problems", title: "orderProblemTextTitle", help: "orderProblemTextHelp", keys: ORDER_PROBLEM_TEXT_FIELDS },
  { id: "delivery-limits", title: "deliveryLimitTextTitle", help: "deliveryLimitTextHelp", keys: DELIVERY_LIMIT_TEXT_FIELDS },
  { id: "address-suggestions", title: "addressSuggestionGroupTitle", help: "addressSuggestionGroupHelp", keys: ADDRESS_SUGGESTION_TEXT_FIELDS },
  { id: "line-entries", title: "lineEntryTextTitle", help: "lineEntryTextHelp", keys: LINE_ENTRY_TEXT_FIELDS },
  { id: "gift-card-recipient", title: "recipientTextTitle", help: "recipientTextHelp", keys: RECIPIENT_TEXT_FIELDS },
] as const;
/** Every checkout-language key this editor lists. */
export const EDITABLE_CHECKOUT_TEXT_KEYS: ReadonlySet<string> = new Set<string>([
  ...TEXT_FIELDS,
  "termsText",
  "termsAcceptText",
  "termsRequiredText",
  "termsLinkText",
  "privacyLinkText",
  ...GIFT_CARD_TEXT_FIELDS,
  ...APP_TEXT_FIELDS,
  ...CARD_TEXT_FIELDS,
  ...PAYMENT_START_TEXT_FIELDS,
  ...ORDER_PROBLEM_TEXT_FIELDS,
  ...DELIVERY_LIMIT_TEXT_FIELDS,
  ...ADDRESS_SUGGESTION_TEXT_FIELDS,
  ...LINE_ENTRY_TEXT_FIELDS,
  ...RECIPIENT_TEXT_FIELDS,
]);
/** The agreement line's link placeholders; the storefront links each to its policy page. */
const TERMS_TOKENS = ["{terms}", "{privacy}"] as const;

/**
 * Whether the storefront can still link both policies in the agreement line:
 * both `{terms}` and `{privacy}`, or (copy saved before the tokens) both link
 * names written out, which the storefront links the same way.
 */
export function termsTextKeepsLinks(copy: Record<string, string>): boolean {
  const text = copy.termsText ?? "";
  if (TERMS_TOKENS.some((token) => text.includes(token))) return TERMS_TOKENS.every((token) => text.includes(token));
  const names = [copy.termsLinkText, copy.privacyLinkText].map((name) => name?.trim() ?? "");
  return names.every((name) => name !== "" && text.includes(name));
}

const FORM_FIELDS: Array<[FieldKey, "orderNotes" | "area", "orderNotesHelp" | "areaHelp"]> = [
  ["showOrderNotesField", "orderNotes", "orderNotesHelp"],
  ["showAreaField", "area", "areaHelp"],
];

function useCanEditCheckout() {
  return useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
}

/** The text in use: the default language's, whose form fields every language's checkout has. */
function checkoutLanguage(languages: readonly Language[] | undefined): Language | undefined {
  return languages?.find((language) => language.isActive);
}

function visibility(language: Language | undefined, key: FieldKey): boolean {
  const saved = (language?.fieldVisibility ?? {}) as Partial<Record<FieldKey, boolean>>;
  return saved[key] ?? true;
}

// ── Customer contact: guest checkout + form fields ──────────────────────

function useRefreshLanguages() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: queryKeys.settings.checkoutLanguages() });
}

/** Reads one language again after a refused save. */
function useLatestLanguage(id: string | undefined) {
  const queryClient = useQueryClient();
  return async () => (await queryClient.fetchQuery({ ...languagesQuery, staleTime: 0 })).languages.find((language) => language.id === id);
}

/**
 * Form fields live on the checkout language; edit the one buyers see. With
 * no language yet, saving creates the English one with these fields. A save
 * sends the revision it loaded, so another tab's change is never overwritten.
 */
function FormFields({ language, disabled }: { language: Language | undefined; disabled: boolean }) {
  const t = useMessages(checkoutMessages);
  const refresh = useRefreshLanguages();
  const latest = useLatestLanguage(language?.id);
  const { draft, setDraft, entry } = useRecordDraft(language ?? null, {
    toDraft: (from) =>
      Object.fromEntries(FORM_FIELDS.map(([key]) => [key, visibility(from ?? undefined, key)])) as Record<FieldKey, boolean>,
    revisionOf: (from) => from.revision,
    latest,
    send: async (fieldVisibility, from) => {
      await (from
        ? apiData(putApiV1AdminSettingsCheckoutLanguagesById({
            path: { id: from.id },
            body: { fieldVisibility, expectedRevision: from.revision },
          }))
        : apiData(postApiV1AdminSettingsCheckoutLanguages({
            body: {
              name: "English",
              code: "en",
              languageData: getCheckoutLanguagePreset("en"),
              fieldVisibility,
            },
          })));
      await refresh();
    },
    fields: (path) => `checkout-field-${path}`,
  });
  useSaveBar({ ...entry, label: t("contactTitle"), locked: disabled });
  return FORM_FIELDS.map(([key, label, help]) => (
    <SettingsCheckbox
      key={key}
      id={`checkout-field-${key}`}
      label={t(label)}
      help={t(help)}
      checked={draft[key]}
      disabled={disabled}
      onCheckedChange={(checked) => setDraft((current) => ({ ...current, [key]: checked }))}
    />
  ));
}

export function CustomerContactCard() {
  const t = useMessages(checkoutMessages);
  const canEdit = useCanEditCheckout();
  const readiness = useQuery(checkoutReadinessQuery);
  const languages = useQuery(languagesQuery);
  const policies = useQuery(policiesQuery);
  // Requiring accounts fails closed until customer sign-in is known to work.
  const signInReady = readiness.data?.hasUsableCustomerSignIn === true;
  const { values, setValue, isLoaded, isLoadError, refetch } = useCheckoutFlowForm(
    (draft) => problemsAt({ "checkout-guest": draft.guestCheckoutEnabled === false && !signInReady && t("signInNotReady") }),
    t("contactTitle"),
  );
  if (isLoadError) return <SettingsLoadFailure title={t("loadFlow")} onRetry={refetch} />;
  if (!isLoaded) return <SettingsCardLoading />;
  const language = checkoutLanguage(languages.data?.languages);
  return (
    <SettingsCard id="customerContact" title={t("contactTitle")} description={t("contactDescription")}>
      <SettingsCheckbox
        id="checkout-guest"
        label={t("guest")}
        help={t("guestHelp")}
        checked={values.guestCheckoutEnabled}
        disabled={!canEdit}
        onCheckedChange={(on) => setValue("guestCheckoutEnabled", on)}
      />
      <SettingsCheckbox
        id="checkout-full-billing"
        label={t("fullBillingAddress")}
        help={t("fullBillingAddressHelp")}
        checked={values.requireFullBillingAddress === true}
        disabled={!canEdit}
        onCheckedChange={(on) => setValue("requireFullBillingAddress", on)}
      />
      <SettingsCheckbox
        id="checkout-terms-acceptance"
        label={t("termsAcceptance")}
        help={t("termsAcceptanceHelp")}
        checked={values.requireTermsAcceptance === true}
        disabled={!canEdit}
        onCheckedChange={(on) => setValue("requireTermsAcceptance", on)}
      />
      {/* Agreeing to a page that does not exist means nothing: the buyer's sentence has no link then. */}
      {values.requireTermsAcceptance === true && policies.data && !policies.data.terms ? (
        <Alert variant="warning">
          <AlertDescription>
            {t("termsPageMissing")}{" "}
            <Link to="/admin/settings/policies" className={standaloneLinkClassName}>{t("termsPageChoose")}</Link>
          </AlertDescription>
        </Alert>
      ) : null}
      <div>
        <Link to="/admin/settings/customer-accounts" className={standaloneLinkClassName}>{t("contactFieldsPointer")}</Link>
      </div>
      <div className="flex flex-col gap-4 border-t border-border pt-4">
        <FormFields
          key={language?.id ?? "none"}
          language={language}
          disabled={!canEdit}
        />
      </div>
    </SettingsCard>
  );
}

/**
 * When downloads, licence keys and gift cards reach the buyer
 * (`checkout.autoFulfilMode`): once the order is paid, or once staff confirm
 * a paid order.
 */
export function DigitalDeliveryCard() {
  const t = useMessages(checkoutMessages);
  const canEdit = useCanEditCheckout();
  const { values, setValue, isLoaded, isLoadError, refetch } = useCheckoutFlowForm(undefined, t("digitalDeliveryTitle"));
  if (isLoadError) return <SettingsLoadFailure title={t("digitalDeliveryTitle")} onRetry={refetch} />;
  if (!isLoaded) return <SettingsCardLoading />;
  const modes = [
    ["after_payment", "digitalAfterPayment", "digitalAfterPaymentHelp"],
    ["after_confirmation", "digitalAfterConfirmation", "digitalAfterConfirmationHelp"],
  ] as const;
  return (
    <SettingsCard id="digitalDelivery" title={t("digitalDeliveryTitle")} description={t("digitalDeliveryDescription")}>
      <RadioGroup
        value={values.autoFulfilMode}
        disabled={!canEdit}
        aria-label={t("digitalDeliveryTitle")}
        onValueChange={(mode) => setValue("autoFulfilMode", mode === "after_confirmation" ? "after_confirmation" : "after_payment")}
      >
        {modes.map(([value, label, description]) => (
          <label key={value} className="flex min-h-11 items-start gap-2 py-1 text-body">
            <span className="flex h-lh items-center"><RadioGroupItem value={value}/></span>
            <span>
              <span className="block font-medium">{t(label)}</span>
              <span className="block text-muted-foreground">{t(description)}</span>
            </span>
          </label>
        ))}
      </RadioGroup>
    </SettingsCard>
  );
}

// ── Checkout text (languages) ───────────────────────────────────────────

interface LanguageDraft {
  name: string;
  code: string;
  languageData: Record<string, string>;
}

function toDraft(language: Language | null): LanguageDraft {
  if (!language) {
    return { name: "", code: "", languageData: getCheckoutLanguagePreset("en") };
  }
  return {
    name: language.name,
    code: language.code,
    languageData: { ...getCheckoutLanguagePreset(language.code), ...(language.languageData as Record<string, string>) },
  };
}

function LanguageForm({ language }: { language: Language | null }) {
  const t = useMessages(checkoutMessages);
  const fieldErrors = useMessages(fieldErrorMessages);
  const common = useMessages(settingsMessages);
  const refresh = useRefreshLanguages();
  const latest = useLatestLanguage(language?.id);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { draft, setDraft, entry } = useRecordDraft(language, {
    toDraft,
    revisionOf: (from) => from.revision,
    latest,
    send: async (next, from, changed) => {
      const named = changed(({ name, code }) => ({ name, code }));
      // Under another code the API starts from that language's own text, so all of this one goes with it.
      const languageData = named.code === undefined ? changed((draft) => draft.languageData) as Record<string, string> : next.languageData;
      await (from
        ? apiData(putApiV1AdminSettingsCheckoutLanguagesById({
            path: { id: from.id },
            body: { ...named, ...(hasChanges(languageData) ? { languageData } : {}), expectedRevision: from.revision },
          }))
        : apiData(postApiV1AdminSettingsCheckoutLanguages({ body: next })));
      await refresh();
    },
    fields: (path) => ({ name: "language-name", code: "language-code" } as Record<string, string>)[path],
  });
  useSaveBar({
    ...entry,
    problems: problemsAt({
      "language-name": !draft.name.trim() && fieldErrors("required"),
      "language-code": !draft.code.trim() && fieldErrors("required"),
      "language-terms": !termsTextKeepsLinks(draft.languageData) && t("termsLinksMissing"),
    }),
  });
  const remove = useCommand({
    mutationFn: () => apiData(deleteApiV1AdminSettingsCheckoutLanguagesById({ path: { id: language!.id } })),
    onSuccess: async () => {
      toast.success(t("deleted"));
      await refresh();
    },
    onError: () => toast.error(common("saveFailed")),
  });
  const setText = (key: string, value: string) =>
    setDraft((current) => ({ ...current, languageData: { ...current.languageData, [key]: value } }));

  return (
    <>
      <FieldRow>
        <SettingsField id="language-name" label={t("name")}>
          <Input id="language-name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </SettingsField>
        <SettingsField id="language-code" label={t("code")} help={t("codeHelp")}>
          <Input
            id="language-code"
            value={draft.code}
            aria-describedby="language-code-note"
            onChange={(event) =>
              setDraft({
                ...draft,
                code: event.target.value,
                languageData: moveCheckoutLanguageData(draft.code, event.target.value, draft.languageData),
              })}
          />
        </SettingsField>
      </FieldRow>
      <div className="grid gap-4 border-t border-border pt-4 sm:grid-cols-2">
        {TEXT_FIELDS.map((key) => (
          <SettingsField key={key} id={`language-${key}`} label={t(key)}>
            <Input id={`language-${key}`} value={draft.languageData[key] ?? ""} onChange={(event) => setText(key, event.target.value)} />
          </SettingsField>
        ))}
      </div>
      <SettingsField
        id="language-terms"
        label={t("termsText")}
        help={t("termsTextHelp")}
      >
        <Textarea id="language-terms" rows={2} value={draft.languageData.termsText ?? ""} onChange={(event) => setText("termsText", event.target.value)} />
      </SettingsField>
      <div className="grid gap-4 sm:grid-cols-2">
        {(["termsAcceptText", "termsRequiredText", "termsLinkText", "privacyLinkText"] as const).map((key) => (
          <SettingsField key={key} id={`language-${key}`} label={t(key)}>
            <Input id={`language-${key}`} value={draft.languageData[key] ?? ""} onChange={(event) => setText(key, event.target.value)} />
          </SettingsField>
        ))}
      </div>
      <section aria-labelledby="language-gift-cards" className="space-y-4 border-t border-border pt-4">
        <div className="space-y-1">
          <h3 id="language-gift-cards" className="text-heading-sm">{t("giftCardTextTitle")}</h3>
          <p className="text-body text-muted-foreground">{t("giftCardTextHelp")}</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {GIFT_CARD_TEXT_FIELDS.map((key) => (
            <SettingsField key={key} id={`language-${key}`} label={t(key)}>
              <Input id={`language-${key}`} value={draft.languageData[key] ?? ""} onChange={(event) => setText(key, event.target.value)} />
            </SettingsField>
          ))}
        </div>
      </section>
      <section aria-labelledby="language-apps" className="space-y-4 border-t border-border pt-4">
        <div className="space-y-1">
          <h3 id="language-apps" className="text-heading-sm">{t("appTextTitle")}</h3>
          <p className="text-body text-muted-foreground">{t("appTextHelp")}</p>
        </div>
        {APP_TEXT_FIELDS.map((key) => (
          <SettingsField key={key} id={`language-${key}`} label={t(key)} help={t(`${key}Help`)}>
            <Textarea id={`language-${key}`} rows={2} value={draft.languageData[key] ?? ""} onChange={(event) => setText(key, event.target.value)} />
          </SettingsField>
        ))}
      </section>
      {TEXT_GROUPS.map((group) => (
        <section key={group.id} aria-labelledby={`language-${group.id}`} className="space-y-4 border-t border-border pt-4">
          <div className="space-y-1">
            <h3 id={`language-${group.id}`} className="text-heading-sm">{t(group.title)}</h3>
            <p className="text-body text-muted-foreground">{t(group.help)}</p>
          </div>
          {group.keys.map((key) => (
            <SettingsField key={key} id={`language-${key}`} label={t(key)} help={t(`${key}Help`)}>
              <Textarea id={`language-${key}`} rows={2} value={draft.languageData[key] ?? ""} onChange={(event) => setText(key, event.target.value)} />
            </SettingsField>
          ))}
        </section>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => setDraft({ ...draft, languageData: getCheckoutLanguagePreset(draft.code) })}
        >
          {t("resetText")}
        </Button>
        {language ? (
          <Button type="button" variant="ghost" onClick={() => setConfirmDelete(true)}>
            {t("deleteLanguage")}
          </Button>
        ) : null}
      </div>
      {language ? (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={common("deleteNamed", { name: language.name })}
          description={t("deleteConfirm", { name: language.name })}
          confirmLabel={common("delete")}
          cancelLabel={common("cancel")}
          isLoading={remove.isPending}
          onConfirm={() => remove.mutate()}
        />
      ) : null}
    </>
  );
}

export function CheckoutTextCard() {
  const t = useMessages(checkoutMessages);
  const canEdit = useCanEditCheckout();
  const { data, isError, refetch } = useQuery(languagesQuery);
  if (isError) return <SettingsLoadFailure title={t("loadLanguages")} onRetry={refetch} />;
  if (!data) return <SettingsCardLoading />;
  return (
    <SettingsCard id="checkoutText"
      title={t("textTitle")}
      description={data.languages.length ? t("textDescription") : t("noLanguages")}
      action={
        <SettingsDialog
          title={t("addLanguage")}
          trigger={<Button type="button" variant="outline" size="sm" disabled={!canEdit}>{t("addLanguage")}</Button>}
        >
          <LanguageForm language={null} />
        </SettingsDialog>
      }
      rows={
        data.languages.length
          ? data.languages.map((language) => (
              <SettingsDialog
                key={language.id}
                title={t("editLanguage", { name: language.name })}
                trigger={
                  <SettingsRow
                    disabled={!canEdit}
                    label={
                      <span className="flex items-center gap-2">
                        {language.name}
                        {language.isActive ? <Badge variant="secondary">{t("mainText")}</Badge> : null}
                      </span>
                    }
                    value={language.code}
                  />
                }
              >
                <LanguageForm language={language} />
              </SettingsDialog>
            ))
          : null
      }
    />
  );
}

// ── Customer requests ───────────────────────────────────────────────────

export function CustomerRequestsCard() {
  const t = useMessages(checkoutMessages);
  const common = useMessages(settingsMessages);
  const canEdit = useCanEditCheckout();
  const { values, setValue, isLoadError, refetch } = useSettingsForm<CustomerRequestPolicy, CustomerRequestPolicy>({
    label: t("requestsTitle"),
    queryKey: customerRequestsQuery.queryKey,
    fetchFn: customerRequestsQuery.queryFn,
    saveFn: async (draft, expectedRevision) => {
      const saved = await apiData(putApiV1AdminSettingsCustomerRequests({ body: { ...draft, expectedRevision } }));
      return { ...saved.policy, revision: saved.revision };
    },
    resolveSavedValues: (saved) => saved,
    defaultValues: {} as CustomerRequestPolicy,
    errorMessage: common("saveFailed"),
    canEdit,
  });
  if (isLoadError) return <SettingsLoadFailure title={t("loadRequests")} onRetry={refetch} />;
  if (values.visibility === undefined) return <SettingsCardLoading />;
  const requests = [
    ["cancellationEnabled", "cancellationHelp"],
    ["returnEnabled", "returnHelp"],
    ["refundEnabled", "refundHelp"],
  ] as const;
  return (
    <SettingsCard id="customerRequests" title={t("requestsTitle")} description={t("requestsDescription")}>
      {requests.map(([key, help]) => (
        <SettingsCheckbox
          key={key}
          id={`request-${key}`}
          label={t(key)}
          help={t(help)}
          checked={values[key]}
          disabled={!canEdit}
          onCheckedChange={(on) => setValue(key, on)}
        />
      ))}
      <div className="border-t border-border pt-4">
        <SettingsCheckbox
          id="request-show-unavailable"
          label={t("showUnavailable")}
          checked={values.visibility === "show_unavailable"}
          disabled={!canEdit}
          onCheckedChange={(checked) => setValue("visibility", checked ? "show_unavailable" : "eligible_only")}
        />
      </div>
      <SettingsField id="request-intro" label={t("intro")}>
        <Textarea
          id="request-intro"
          rows={3}
          maxLength={CUSTOMER_REQUEST_INTRO_MAX_LENGTH}
          disabled={!canEdit}
          value={values.introText ?? ""}
          placeholder={t("introPlaceholder")}
          onChange={(event) => setValue("introText", event.target.value || null)}
        />
      </SettingsField>
    </SettingsCard>
  );
}

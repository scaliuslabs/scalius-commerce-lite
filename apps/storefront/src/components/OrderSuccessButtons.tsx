import { buyerApiErrorText } from "@/lib/buyer-api-errors";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type {
  OrderReceiptSupportRequest,
  OrderReceiptSupportRequestAction,
  OrderReceiptSupportRequestType,
} from "@/lib/api/types";
import {
  getOrderReceiptReturnAddressText,
  getOrderReceiptSupportActionLabel,
  getOrderReceiptSupportRequestLabel,
  getOrderReceiptSupportStatusMessage,
  orderReceiptSupportRequestNeedsStoreContact,
} from "@/lib/order-success-localization";
import type { StoreContactLink } from "@/lib/store-contact";
import { StoreContactLine } from "@/components/StoreContactLine";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { normalizeBdMobile } from "@scalius/shared/phone-input";
import type { AuthModalOpenDetail, AuthModalPrefill } from "@/components/AuthModal";
import { getCustomerSession, type CustomerInfo } from "@/lib/api/customer-auth";
import { AlertCircle, CheckCircle2, HelpCircle, Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pagePath } from "@/lib/presence-url";
import { pageDigits, typedQuantity } from "@/lib/checkout-text";

type OrderSuccessButtonsProps = {
  orderId?: string;
  /** Saved to some customer account (not necessarily the viewer's). */
  accountLinked?: boolean;
  /** The order's own contact, to pre-fill sign-in / create account. */
  accountPrefill?: AuthModalPrefill;
  supportRequests?: OrderReceiptSupportRequest[];
  supportRequestActions?: OrderReceiptSupportRequestAction[];
  /** Opened by tracking or later: no "Continue shopping" and no sign-in-to-track upsell. */
  statusView?: boolean;
  /** Business settings phone / WhatsApp / email, shown when a request is declined or settled. */
  storeContact?: StoreContactLink[];
  /** The store's own address, where an accepted return goes. */
  storeAddress?: string;
  copy: CheckoutLanguageData;
};

type SubmitState =
  | { status: "idle"; message: string | null }
  | { status: "submitting"; message: string | null }
  | { status: "success"; message: string }
  | { status: "error"; message: string };

/**
 * One line per state. "hidden": saved to someone else's account, or placed
 * with contacts the signed-in account doesn't have. "refused": the store said
 * why it can't be saved.
 */
type AccountCardState = "checking" | "saved" | "save" | "saving" | "sign_in" | "refused" | "hidden";

const samePhone = (a?: string | null, b?: string | null) =>
  Boolean(a && b && (normalizeBdMobile(a) ?? a.trim()) === (normalizeBdMobile(b) ?? b.trim()));
const sameEmail = (a?: string | null, b?: string | null) =>
  Boolean(a?.trim() && a.trim().toLowerCase() === b?.trim().toLowerCase());

/** The account can hold this order only if it shares the order's phone or email. */
function accountSharesOrderContact(account: CustomerInfo, order: AuthModalPrefill | undefined): boolean {
  if (!order?.phone && !order?.email) return true;
  return samePhone(account.phone, order.phone) || sameEmail(account.email, order.email);
}

const EMPTY_SUPPORT_REQUESTS: OrderReceiptSupportRequest[] = [];
const EMPTY_SUPPORT_REQUEST_ACTIONS: OrderReceiptSupportRequestAction[] = [];

function getSupportToneClass(severity: OrderReceiptSupportRequest["severity"]) {
  switch (severity) {
    case "success":
      return "border-success/40 bg-success/10 text-foreground";
    case "warning":
      return "border-warning/50 bg-warning/10 text-foreground";
    case "danger":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    default:
      return "border-border bg-muted/40 text-foreground";
  }
}

export default function OrderSuccessButtons({
  orderId,
  accountLinked = false,
  accountPrefill,
  supportRequests: initialSupportRequests = EMPTY_SUPPORT_REQUESTS,
  supportRequestActions: initialSupportRequestActions = EMPTY_SUPPORT_REQUEST_ACTIONS,
  statusView = false,
  storeContact,
  storeAddress,
  copy,
}: OrderSuccessButtonsProps) {
  const [accountCard, setAccountCard] = useState<AccountCardState>("checking");
  const [accountMessage, setAccountMessage] = useState("");
  const claimAfterAuthRef = useRef(false);
  const [supportRequests, setSupportRequests] = useState(initialSupportRequests);
  const [supportRequestActions, setSupportRequestActions] = useState(initialSupportRequestActions);
  const [selectedSupportType, setSelectedSupportType] = useState<OrderReceiptSupportRequestType | null>(null);
  const [supportReason, setSupportReason] = useState("");
  /** A return: the chosen lines and how many of each come back (buyer QA m4). */
  const [returnSelection, setReturnSelection] = useState<Record<string, number>>({});
  const [supportSubmitState, setSupportSubmitState] = useState<SubmitState>({ status: "idle", message: null });

  const claimOrderToAccount = useCallback(async () => {
    if (!orderId) return;
    setAccountCard("saving");
    setAccountMessage("");
    try {
      const response = await fetch("/api/order-receipt/claim-account", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId }),
      });
      const payload = await response.json().catch(() => null) as {
        success?: boolean;
        error?: string | { message?: string };
      } | null;
      if (response.ok && payload?.success !== false) {
        setAccountCard("saved");
        return;
      }
      // A refusal is final (another person's order), in the page's language.
      if (response.status === 403) {
        setAccountCard("refused");
        setAccountMessage(buyerApiErrorText(payload, { status: response.status }));
        return;
      }
      throw new Error("account_claim_failed");
    } catch {
      setAccountCard("save");
      setAccountMessage(copy.orderReceiptSaveFailedText);
    }
  }, [copy.orderReceiptSaveFailedText, orderId]);

  /** A signed-in viewer sees "Saved" only for their own account's order. */
  const resolveSignedInCard = useCallback(async (): Promise<AccountCardState> => {
    if (!accountLinked) {
      const session = await getCustomerSession();
      if (!session.authenticated || !session.customer) return session.unavailable ? "save" : "sign_in";
      return accountSharesOrderContact(session.customer, accountPrefill) ? "save" : "hidden";
    }
    if (!orderId) return "hidden";
    try {
      // "Not yours" is a normal answer (200, owned: false), never a logged 404.
      const response = await fetch(
        `/api/customer-auth/orders/${encodeURIComponent(orderId)}/owned`,
        { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } },
      );
      const payload = await response.json().catch(() => null) as { owned?: unknown } | null;
      return response.ok && payload?.owned === true ? "saved" : "hidden";
    } catch {
      return "hidden";
    }
  }, [accountLinked, accountPrefill, orderId]);

  useEffect(() => {
    let cancelled = false;
    const settle = (state: AccountCardState) => {
      if (!cancelled) setAccountCard(state);
    };
    if (document.cookie.includes("cs_auth=1")) void resolveSignedInCard().then(settle);
    else settle("sign_in");

    const handleCustomerLogin = () => {
      if (claimAfterAuthRef.current && !accountLinked) {
        claimAfterAuthRef.current = false;
        void claimOrderToAccount();
        return;
      }
      void resolveSignedInCard().then(settle);
    };
    window.addEventListener("customer-login", handleCustomerLogin);
    return () => {
      cancelled = true;
      window.removeEventListener("customer-login", handleCustomerLogin);
    };
  }, [accountLinked, claimOrderToAccount, resolveSignedInCard]);

  const openAuthForOrder = () => {
    claimAfterAuthRef.current = true;
    const detail: AuthModalOpenDetail = { prefill: accountPrefill ?? {}, source: "receipt" };
    window.dispatchEvent(new CustomEvent("open-auth-modal", { detail }));
  };

  useEffect(() => {
    setSupportRequests(initialSupportRequests);
  }, [initialSupportRequests]);

  useEffect(() => {
    setSupportRequestActions(initialSupportRequestActions);
  }, [initialSupportRequestActions]);

  const activeSupportRequest = useMemo(
    () => supportRequests.find((request) => request.active) ?? null,
    [supportRequests],
  );
  const latestSupportRequest = supportRequests[0] ?? null;
  const returnAddressText = latestSupportRequest && getOrderReceiptReturnAddressText(latestSupportRequest, storeAddress, copy);
  const availableSupportActions = useMemo(
    () => supportRequestActions.filter((action) => action.eligible),
    [supportRequestActions],
  );
  const selectedSupportAction = selectedSupportType
    ? availableSupportActions.find((action) => action.type === selectedSupportType)
    : null;
  const handlePrintOrder = () => {
    window.print();
  };

  const handleSelectSupportAction = (action: OrderReceiptSupportRequestAction) => {
    setSelectedSupportType(action.type);
    setSupportSubmitState({ status: "idle", message: null });
  };

  const handleSubmitSupportRequest = async () => {
    const reason = supportReason.trim();
    if (!orderId || !selectedSupportType) {
      setSupportSubmitState({
        status: "error",
        message: copy.orderReceiptMissingProofText,
      });
      return;
    }

    const returnLines = selectedSupportAction?.type === "return" ? selectedSupportAction.returnableItems ?? [] : [];
    const items = returnLines
      .filter((line) => returnSelection[line.orderItemId] !== undefined)
      .map((line) => ({ orderItemId: line.orderItemId, quantity: returnSelection[line.orderItemId]! }));
    if (returnLines.length > 0 && items.length === 0) {
      setSupportSubmitState({ status: "error", message: copy.orderReceiptChooseReturnItemsText });
      return;
    }

    if (reason.length < 3) {
      setSupportSubmitState({
        status: "error",
        message: copy.orderReceiptReasonRequiredText,
      });
      document.getElementById("receiptSupportReason")?.focus();
      return;
    }

    setSupportSubmitState({ status: "submitting", message: null });
    try {
      const response = await fetch("/api/order-support/receipt-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId,
          type: selectedSupportType,
          reason,
          message: null,
          ...(items.length > 0 ? { items } : {}),
        }),
      });
      const payload = await response.json().catch(() => null) as {
        success?: boolean;
        data?: {
          request?: OrderReceiptSupportRequest;
          supportRequests?: OrderReceiptSupportRequest[];
          supportRequestActions?: OrderReceiptSupportRequestAction[];
          supportRequestIntro?: string;
        };
      } | null;

      if (!response.ok || payload?.success === false || !payload?.data?.request) {
        throw new Error("support_request_failed");
      }

      setSupportRequests(payload.data.supportRequests ?? [payload.data.request]);
      setSupportRequestActions(payload.data.supportRequestActions ?? []);
      setSelectedSupportType(null);
      setSupportReason("");
      setReturnSelection({});
      setSupportSubmitState({
        status: "success",
        message: copy.orderReceiptRequestSentText,
      });
    } catch {
      setSupportSubmitState({
        status: "error",
        message: copy.orderReceiptSupportFailedText,
      });
    }
  };

  return (
    <div className="no-print flex flex-col items-center space-y-6" data-part="actions">
      <div className="mt-6 flex w-full max-w-md flex-col justify-center gap-2 sm:flex-row">
        {!statusView && <a
          href={pagePath("/")}
          className="inline-flex min-h-11 flex-1 items-center justify-center rounded-xl bg-primary px-6 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary-hover"
        >
          <svg
            className="w-5 h-5 me-2"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M10 19l-7-7m0 0l7-7m-7 7h18"
            />
          </svg>
          {copy.continueShoppingText}
        </a>}
        <Button
          variant="outline"
          className="h-auto min-h-11 flex-1 rounded-xl border-border px-6 py-2.5 font-medium transition-colors hover:bg-muted"
          onClick={handlePrintOrder}
        >
          <svg
            className="w-5 h-5 me-2"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z"
            />
          </svg>
          {copy.orderReceiptPrintText}
        </Button>
      </div>

      {accountCard !== "checking" && accountCard !== "hidden" && !(statusView && accountCard === "sign_in") && (
        <div className="flex w-full max-w-xl flex-col gap-3 rounded-xl border border-border p-4 text-start sm:flex-row sm:items-center sm:justify-between">
          {accountCard === "saved" ? (
            <p className="text-sm text-foreground">
              {copy.orderReceiptAccountSavedText} ·{" "}
              <a
                href={pagePath(`/account/orders/${encodeURIComponent(orderId ?? "")}`)}
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                {copy.orderReceiptViewOrderText}
              </a>
            </p>
          ) : accountCard === "save" || accountCard === "saving" ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 border-border font-medium"
              onClick={() => void claimOrderToAccount()}
              disabled={accountCard === "saving"}
            >
              {accountCard === "saving" ? copy.orderReceiptSavingText : copy.orderReceiptSaveToAccountText}
            </Button>
          ) : accountCard === "sign_in" ? (
            <>
              <p className="text-sm text-foreground">{copy.orderReceiptAccountSignInText}</p>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 shrink-0 border-border font-medium"
                onClick={openAuthForOrder}
              >
                {copy.orderReceiptSignInText}
              </Button>
            </>
          ) : null}
          <p aria-live="polite" className={`text-sm empty:hidden ${accountCard === "refused" ? "text-foreground" : "text-destructive"}`}>
            {accountMessage}
          </p>
        </div>
      )}

      <div className="w-full max-w-xl rounded-xl border border-border bg-background p-4 text-start">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary-ink">
            {activeSupportRequest ? <CheckCircle2 className="h-5 w-5" /> : <HelpCircle className="h-5 w-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-foreground">{copy.orderReceiptHelpText}</p>
            <a
              href={pagePath("/track-order")}
              className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline-offset-4 hover:underline"
            >
              {copy.trackOrderText}
            </a>
          </div>
        </div>

        {latestSupportRequest ? (
          <div className={`mt-4 rounded-lg border px-3 py-2 text-sm ${getSupportToneClass(latestSupportRequest.severity)}`}>
            <p className="font-medium">{getOrderReceiptSupportRequestLabel(latestSupportRequest, copy)}</p>
            <p className="mt-1 text-xs opacity-80">
              {getOrderReceiptSupportStatusMessage(latestSupportRequest, copy)}
            </p>
            {returnAddressText ? <p className="mt-1 text-sm text-foreground">{returnAddressText}</p> : null}
            {orderReceiptSupportRequestNeedsStoreContact(latestSupportRequest, storeAddress) ? (
              <StoreContactLine links={storeContact} label={copy.storeContactLabelText} className="mt-1 text-xs text-foreground" />
            ) : null}
          </div>
        ) : null}

        {!activeSupportRequest && availableSupportActions.length > 0 ? (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap gap-2">
              {availableSupportActions.map((action) => (
                <button
                  key={action.type}
                  type="button"
                  className={`inline-flex min-h-11 items-center justify-center rounded-lg border px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-70 ${
                    selectedSupportType === action.type
                      ? "border-primary bg-primary/10 text-primary-ink-ink"
                      : action.eligible
                        ? "border-border bg-muted/20 text-foreground hover:border-primary/40"
                        : "border-border bg-muted/10 text-muted-foreground"
                  }`}
                  onClick={() => handleSelectSupportAction(action)}
                >
                  <span>{getOrderReceiptSupportActionLabel(action.type, copy)}</span>
                </button>
              ))}
            </div>

            {selectedSupportAction && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
                {selectedSupportAction.type === "return" && (selectedSupportAction.returnableItems?.length ?? 0) > 0 ? (
                  <fieldset>
                    <legend className="text-xs font-medium text-foreground">{copy.orderReceiptReturnItemsText}</legend>
                    <div className="mt-1 space-y-1">
                      {selectedSupportAction.returnableItems!.map((line) => {
                        const name = line.variantLabel ? `${line.productName} (${line.variantLabel})` : line.productName;
                        const chosen = returnSelection[line.orderItemId];
                        return (
                          <div key={line.orderItemId} className="flex min-h-11 items-center gap-3 text-sm text-foreground">
                            <input
                              type="checkbox"
                              id={`receiptReturn-${line.orderItemId}`}
                              className="h-4 w-4 accent-primary"
                              checked={chosen !== undefined}
                              onChange={(event) => setReturnSelection((current) => {
                                const next = { ...current };
                                if (event.target.checked) next[line.orderItemId] = 1;
                                else delete next[line.orderItemId];
                                return next;
                              })}
                            />
                            <label htmlFor={`receiptReturn-${line.orderItemId}`} className="min-w-0 flex-1">{name}</label>
                            {line.quantity > 1 && chosen !== undefined ? (
                              <input
                                inputMode="numeric"
                                autoComplete="off"
                                value={pageDigits(String(chosen))}
                                aria-label={name}
                                className="h-11 w-20 rounded-lg border border-input bg-background px-2 text-end tabular-nums"
                                onChange={(event) => {
                                  const quantity = typedQuantity(event.target.value, line.quantity);
                                  setReturnSelection((current) => ({ ...current, [line.orderItemId]: quantity }));
                                }}
                              />
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </fieldset>
                ) : null}
                <div>
                  <label htmlFor="receiptSupportReason" className="text-xs font-medium text-foreground">
                    {copy.orderReceiptReasonText}
                  </label>
                  <Textarea
                    id="receiptSupportReason"
                    aria-label={copy.orderReceiptReasonAriaText}
                    aria-invalid={supportSubmitState.status === "error" && supportReason.trim().length < 3 ? true : undefined}
                    aria-describedby="receiptSupportStatus"
                    maxLength={500}
                    value={supportReason}
                    onChange={(event) => setSupportReason(event.target.value)}
                    className="mt-1 min-h-20 bg-background"
                    placeholder={copy.orderReceiptReasonPlaceholderText}
                  />
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <p id="receiptSupportStatus" className="min-h-5 text-sm text-muted-foreground" aria-live="polite">
                    {supportSubmitState.status === "error" ? (
                      <span className="inline-flex items-center gap-1 text-destructive">
                        <AlertCircle className="h-4 w-4" />
                        {supportSubmitState.message}
                      </span>
                    ) : supportSubmitState.status === "success" ? (
                      <span className="inline-flex items-center gap-1 text-primary">
                        <CheckCircle2 className="h-4 w-4" />
                        {supportSubmitState.message}
                      </span>
                    ) : null}
                  </p>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="border-border"
                      onClick={() => {
                        setSelectedSupportType(null);
                        setSupportSubmitState({ status: "idle", message: null });
                      }}
                      disabled={supportSubmitState.status === "submitting"}
                    >
                      {copy.orderReceiptCancelText}
                    </Button>
                    <Button
                      type="button"
                      onClick={() => void handleSubmitSupportRequest()}
                      disabled={supportSubmitState.status === "submitting"}
                    >
                      {supportSubmitState.status === "submitting" && <Loader2 className="h-4 w-4 animate-spin" />}
                       {copy.orderReceiptSendRequestText}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : !latestSupportRequest && supportRequestActions.length > 0 ? (
          <p className="mt-4 rounded-lg border border-border bg-muted/20 px-3 py-2 text-sm text-muted-foreground">
            {copy.orderReceiptSupportUnavailableText}
          </p>
        ) : null}

        {supportSubmitState.status === "success" && !activeSupportRequest && (
          <p className="mt-3 inline-flex items-center gap-1 text-sm text-primary" aria-live="polite">
            <CheckCircle2 className="h-4 w-4" />
            {supportSubmitState.message}
          </p>
        )}
      </div>
    </div>
  );
}

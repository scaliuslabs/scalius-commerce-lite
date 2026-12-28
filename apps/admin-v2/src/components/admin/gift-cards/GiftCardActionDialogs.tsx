import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRecordDialog } from "~/hooks/use-record-dialog";
import { toast } from "~/lib/toast";
import { GIFT_CARD_LIMITS } from "@scalius/core/modules/gift-cards/browser";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { MoneyInput } from "~/components/admin/shared/MoneyInput";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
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
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { Textarea } from "~/components/ui/textarea";
import { translate, useMessages } from "~/i18n";
import { giftCardsMessages, type GiftCardMessageKey } from "~/i18n/gift-cards";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { getServerFnError } from "~/lib/api-helpers";
import { giftCardQueryOptions, type GiftCardDetail } from "~/lib/api-query-options/gift-cards";
import { GiftCardCustomerPicker } from "./GiftCardCustomerPicker";
import { Field, FieldRow } from "~/components/ui/field";
import {
  adjustmentFor,
  formatGiftCardMoney,
  giftCardExpiresAtFromDay,
  giftCardLastDay,
  isValidExpiryDay,
  todayStoreDay,
  type AdjustDirection,
  type AdjustErrors,
} from "./gift-card-format";
import { useAdjustGiftCard, useUpdateGiftCard, type UpdateGiftCardInput } from "./use-gift-card-mutations";
import { DateInput } from "~/components/ui/date-input";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

/**
 * What a failed gift-card write says. A 409 is the version check: someone
 * changed the card, which has been reloaded (the mutations refetch it).
 */
export function giftCardErrorText(error: unknown, fallback: GiftCardMessageKey): string {
  if (isAdminApiConflictError(error)) return translate(giftCardsMessages, "conflict");
  return getServerFnError(error, translate(giftCardsMessages, fallback));
}

/**
 * The shell every card action shares: title, help, an error banner, the form and a
 * two-button footer. Closing with unsaved edits (Esc, outside click, Cancel) asks first.
 */
function ActionDialog({ open, onOpenChange, busy, dirty, formId, title, description, error, submitLabel, onSubmit, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  /** The form differs from what the dialog opened with. */
  dirty: boolean;
  formId: string;
  title: string;
  description?: string;
  error: string | null;
  submitLabel: string;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const t = useMessages(giftCardsMessages);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy) onSubmit();
  };
  const { requestClose, discardDialog } = useDirtyDialogClose({ dirty, busy, onClose: () => onOpenChange(false) });
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? <DialogDescription>{description}</DialogDescription> : null}
          </DialogHeader>
          <form id={formId} method="post" noValidate className="space-y-4" onSubmit={submit}>
            {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
            {children}
          </form>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>{t("cancel")}</Button>
            <Button type="submit" form={formId} loading={busy}>{submitLabel}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog {...discardDialog} />
    </>
  );
}

/** Add or remove value with a required reason; one request key per intent, so a retry adds nothing twice. */
export function AdjustBalanceDialog({ card, open, onOpenChange }: {
  card: GiftCardDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(giftCardsMessages);
  const [direction, setDirection] = useState<AdjustDirection>("increase");
  const [amount, setAmount] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<AdjustErrors>({});
  const mutation = useAdjustGiftCard(card.id);
  const reset = mutation.reset;

  useEffect(() => {
    if (!open) return;
    setDirection("increase");
    setAmount(null);
    setReason("");
    setErrors({});
    reset();
  }, [open, reset]);

  const result = adjustmentFor({ direction, amount, reason }, card);
  const preview = "deltaMinor" in result ? card.balanceMinor + result.deltaMinor : null;
  const shown = (field: "amount" | "reason") => (errors[field] ? t(errors[field]!) : undefined);

  const submit = () => {
    if ("errors" in result) {
      setErrors(result.errors);
      document.getElementById(result.errors.amount ? "gift-card-adjust-amount" : "gift-card-adjust-reason")?.focus();
      return;
    }
    mutation.mutate(
      result.body,
      {
        onSuccess: () => {
          toast.success(t("adjusted"));
          onOpenChange(false);
        },
      },
    );
  };

  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={mutation.isPending}
      dirty={direction !== "increase" || amount !== null || reason !== ""}
      formId="gift-card-adjust"
      title={t("adjustBalance")}
      description={t("adjustHelp")}
      error={mutation.isError ? giftCardErrorText(mutation.error, "saveFailed") : null}
      submitLabel={t("save")}
      onSubmit={submit}
    >
      <CommandKeyNotice notice={mutation.notice({})} target="giftCard" />
      <FieldRow>
        <Field id="gift-card-adjust-direction" label={t("direction")}>
          <SearchableSelect
            id="gift-card-adjust-direction"
            value={direction}
            disabled={mutation.isPending}
            onValueChange={(value) => {
              setDirection(value === "decrease" ? "decrease" : "increase");
              setErrors((current) => ({ ...current, amount: undefined }));
            }}
            triggerClassName="w-full"
            options={[{ value: "increase", label: t("increase") }, { value: "decrease", label: t("decrease") }]}
          />
        </Field>
        <Field id="gift-card-adjust-amount" label={t("amount")} error={shown("amount")}>
          <MoneyInput
            id="gift-card-adjust-amount"
            exact
            currencyCode={card.currencyCode}
            value={amount}
            disabled={mutation.isPending}
            aria-invalid={errors.amount ? true : undefined}
            onValueChange={(value) => {
              setAmount(value);
              setErrors((current) => ({ ...current, amount: undefined }));
            }}
          />
        </Field>
      </FieldRow>
      <p className="text-body tabular-nums text-muted-foreground" aria-live="polite">
        {t("newBalance", { amount: formatGiftCardMoney(preview ?? card.balanceMinor, card.currencyCode) })}
      </p>
      <Field id="gift-card-adjust-reason" label={t("reason")} help={t("reasonHelp")} error={shown("reason")}>
        <Textarea
          id="gift-card-adjust-reason"
          value={reason}
          rows={2}
          maxLength={GIFT_CARD_LIMITS.maxNoteLength}
          disabled={mutation.isPending}
          aria-invalid={errors.reason ? true : undefined}
          onChange={(event) => {
            setReason(event.target.value);
            setErrors((current) => ({ ...current, reason: undefined }));
          }}
        />
      </Field>
    </ActionDialog>
  );
}

/** One change to a card, sent alone under the version it was made on. */
function useCardDialog<T extends object>(card: GiftCardDetail, open: boolean, onOpenChange: (open: boolean) => void, { body, saved, ...options }: {
  toDraft: (card: GiftCardDetail | null) => T;
  body: (draft: T) => Omit<UpdateGiftCardInput, "version">;
  saved: "expirySaved" | "detailsSaved";
} & Pick<Parameters<typeof useRecordDialog<GiftCardDetail, T>>[1], "coupled" | "show">) {
  const t = useMessages(giftCardsMessages);
  const queryClient = useQueryClient();
  const update = useUpdateGiftCard(card.id);
  return useRecordDialog(card, {
    ...options,
    open,
    onOpenChange,
    revisionOf: (from) => from.version,
    latest: async () => (await queryClient.fetchQuery({ ...giftCardQueryOptions(card.id), staleTime: 0 })).giftCard,
    send: (_draft, from, changed) => update.mutateAsync({ ...changed(body), version: from!.version }),
    fields: (path) => ({ mode: "gift-card-expiry-day", day: "gift-card-expiry-day", customer: "gift-card-edit-customer", note: "gift-card-edit-note" } as Record<string, string>)[path],
    onSaved: () => toast.success(t(saved)),
  });
}

/** Extend, change or remove the expiry (the card's `version` guards against a stale edit). */
export function ExpiryDialog({ card, open, onOpenChange }: {
  card: GiftCardDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(giftCardsMessages);
  const form = useCardDialog(card, open, onOpenChange, {
    toDraft: (from): { mode: "never" | "date"; day: string } => {
      const day = giftCardLastDay(from!.expiresAt) ?? "";
      return { mode: day ? "date" : "never", day };
    },
    body: ({ mode, day }) => ({ expiresAt: mode === "date" && isValidExpiryDay(day) ? giftCardExpiresAtFromDay(day) : null }),
    // Whether it expires and the day are one choice.
    coupled: { expiry: ["mode", "day"] },
    saved: "expirySaved",
  });
  const { mode, day } = form.draft;
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { if (open) setInvalid(false); }, [open]);
  const edit = (patch: Partial<typeof form.draft>) => {
    form.setDraft((current) => ({ ...current, ...patch }));
    setInvalid(false);
  };

  const submit = () => {
    if (mode === "never" || isValidExpiryDay(day)) return form.submit();
    setInvalid(true);
    document.getElementById("gift-card-expiry-day")?.focus();
  };

  const error = invalid ? t("expiryInvalid") : undefined;
  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={form.busy}
      dirty={form.dirty}
      formId="gift-card-expiry-form"
      title={t("expiryTitle")}
      description={t("expiryDialogHelp")}
      error={form.error ? giftCardErrorText(form.error, "saveFailed") : null}
      submitLabel={t("save")}
      onSubmit={submit}
    >
      <RadioGroup
        value={mode}
        disabled={form.busy}
        aria-label={t("expires")}
        onValueChange={(value) => {
          edit(value === "date" ? { mode: "date" } : { mode: "never", day: giftCardLastDay(card.expiresAt) ?? "" });
        }}
      >
        <div className="flex items-center gap-3">
          <RadioGroupItem id="gift-card-expiry-never" value="never" />
          <Label htmlFor="gift-card-expiry-never">{t("neverExpires")}</Label>
        </div>
        <div className="flex items-center gap-3">
          <RadioGroupItem id="gift-card-expiry-date" value="date" />
          <Label htmlFor="gift-card-expiry-date">{t("setExpiry")}</Label>
        </div>
      </RadioGroup>
      {mode === "date" ? (
        <Field id="gift-card-expiry-day" label={t("expiryDate")} help={t("expiryHelp")} error={error}>
          <DateInput
            id="gift-card-expiry-day"
            min={todayStoreDay()}
            value={day}
            disabled={form.busy}
            aria-invalid={invalid ? true : undefined}
            onValueChange={(next) => edit({ day: next })}
          />
        </Field>
      ) : null}
    </ActionDialog>
  );
}

/** Who the card belongs to and the staff note. Only what changed is sent. */
export function EditDetailsDialog({ card, open, onOpenChange }: {
  card: GiftCardDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(giftCardsMessages);
  const form = useCardDialog(card, open, onOpenChange, {
    toDraft: (from) => ({ customer: from!.customer, note: from!.note ?? "" }),
    body: ({ customer, note }) => ({ customerId: customer?.id ?? null, note: note.trim() || null }),
    coupled: { customer: ["customer"] },
    show: (_path, value) => (value as { name?: string } | null)?.name,
    saved: "detailsSaved",
  });
  const { customer, note } = form.draft;

  return (
    <ActionDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={form.busy}
      dirty={form.dirty}
      formId="gift-card-details"
      title={t("editDetailsTitle")}
      error={form.error ? giftCardErrorText(form.error, "saveFailed") : null}
      submitLabel={t("save")}
      onSubmit={form.submit}
    >
      <Field id="gift-card-edit-customer" label={t("customer")} help={t("customerHelp")}>
        <GiftCardCustomerPicker
          id="gift-card-edit-customer"
          value={customer?.id ?? ""}
          selectedLabel={customer?.name}
          disabled={form.busy}
          describedBy="gift-card-edit-customer-help"
          onChange={(next) => form.setDraft((current) => ({ ...current, customer: next }))}
        />
      </Field>
      <Field id="gift-card-edit-note" label={t("note")} help={t("noteHelp")}>
        <Textarea
          id="gift-card-edit-note"
          value={note}
          rows={3}
          maxLength={GIFT_CARD_LIMITS.maxNoteLength}
          disabled={form.busy}
          aria-describedby="gift-card-edit-note-help"
          onChange={(event) => {
            const text = event.target.value;
            form.setDraft((current) => ({ ...current, note: text }));
          }}
        />
      </Field>
    </ActionDialog>
  );
}

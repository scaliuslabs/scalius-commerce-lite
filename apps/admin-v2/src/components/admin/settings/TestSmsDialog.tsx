import { useState } from "react";
import { toast } from "~/lib/toast";
import { isOrderNotificationType, type TemplatedNotificationType } from "@scalius/core/modules/notifications/browser";
import { AdminPhoneInput } from "~/components/admin/shared/AdminPhoneInput";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Field } from "~/components/ui/field";
import { useMessages } from "~/i18n";
import { notificationTemplateMessages } from "~/i18n/settings-notifications";
import { toE164Phone } from "~/lib/admin-phone";
import { getServerFnError } from "~/lib/api-helpers";
import { useCommand } from "~/lib/use-command";

/** Sends the SMS draft to a phone staff name. */
export function TestSmsDialog({
  open,
  onOpenChange,
  event,
  body,
  locale,
  sendTest,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  event: TemplatedNotificationType;
  body: string;
  /** The store language the draft is in (its frame and digits); undefined: the default. */
  locale?: string;
  sendTest: (body: Record<string, string>) => Promise<unknown>;
}) {
  const t = useMessages(notificationTemplateMessages);
  const [phone, setPhone] = useState("");
  const [left, setLeft] = useState(false);
  const test = useCommand({ mutationFn: sendTest });
  const sending = test.isPending;
  const invalid = !toE164Phone(phone);
  const error = (test.error ? getServerFnError(test.error) : null) ?? (invalid && left ? t("testPhoneInvalid") : null);

  function send() {
    if (invalid) {
      setLeft(true);
      return;
    }
    test.mutate({ channel: "sms", event, body, phone, ...(locale ? { locale } : {}) }, {
      onSuccess: () => {
        toast.success(t("testSent"));
        onOpenChange(false);
      },
    });
  }

  return (
    <Dialog open={open} onOpenChange={test.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("testSmsTitle")}</DialogTitle>
          <DialogDescription>{isOrderNotificationType(event) ? t("testSmsHelp") : t("testSmsHelpSample")}</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          className="space-y-4"
          onSubmit={(submitEvent) => {
            submitEvent.preventDefault();
            send();
          }}
        >
          <Field id="test-sms-phone" label={t("testPhone")} error={error ? error : undefined}>
            <AdminPhoneInput
              id="test-sms-phone"
              value={phone}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "test-sms-phone-note" : undefined}
              onChange={(value) => {
                setPhone(value);
                test.reset();
              }}
              onBlur={() => setLeft(true)}
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
            <Button type="submit" loading={sending}>{t("send")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

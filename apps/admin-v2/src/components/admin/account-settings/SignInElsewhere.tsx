import { useState } from "react";
import { AlertCircle, ExternalLink } from "lucide-react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { useMessages } from "~/i18n";
import { accountMessages } from "~/i18n/account";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { useCommand } from "~/lib/use-command";
import { accountFailureMessage } from "./account-error";
import type { User } from "./ProfileHeader";

/**
 * In the place of the password and two-step cards for who has no password of
 * this store: both are at the sign-in service, so the card says so and opens
 * it. Without a service (the store moved away from it) there is no password
 * anywhere yet, and the card mails the link that makes one.
 */
export function SignInElsewhere({ service, user }: {
  service: { name: string; url: string } | null;
  user: User;
}) {
  const t = useMessages(accountMessages);
  if (!service) return <FirstPassword email={user.email} />;
  const { name, url } = service;
  return (
    <Card id="password" className="scroll-mt-4">
      <CardHeader>
        <CardTitle>{t("signInElsewhereTitle")}</CardTitle>
        <CardDescription>{name ? t("signInElsewhereHelp", { name }) : t("signInElsewhereHelpUnnamed")}</CardDescription>
      </CardHeader>
      {url || user.twoFactorEnabled ? (
        <CardContent className="flex flex-col items-start gap-3">
          {/* On here from before, or because the store asked for it: when it is asked, in truth. */}
          {user.twoFactorEnabled ? <p className="text-body text-muted-foreground">{name ? t("ownCodeToo", { name }) : t("ownCodeTooUnnamed")}</p> : null}
          {url ? (
            <Button asChild variant="outline" size="words" className="max-w-full">
              <a href={url} target="_blank" rel="noreferrer">
                {name ? t("openSignInService", { name }) : t("openSignInServiceUnnamed")}
                <ExternalLink aria-hidden="true" />
              </a>
            </Button>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  );
}

function FirstPassword({ email }: { email: string }) {
  const t = useMessages(accountMessages);
  const [sent, setSent] = useState(false);
  const mail = useCommand({
    mutationFn: async () => {
      const response = await fetch(withDashboardBasePath("/api/auth/request-password-reset"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (!response.ok) throw new AdminApiResponseError("The password link was not sent", response.status);
    },
    onSuccess: () => setSent(true),
  });
  const failure = mail.error ? accountFailureMessage(mail.error, () => null) : null;
  return (
    <Card id="password" className="scroll-mt-4">
      <CardHeader>
        <CardTitle>{t("password")}</CardTitle>
        <CardDescription>{t(sent ? "firstPasswordSent" : "firstPasswordHelp", { email })}</CardDescription>
      </CardHeader>
      {sent ? null : (
        <CardContent className="flex flex-col items-start gap-3">
          {failure ? (
            <Alert variant="destructive">
              <AlertCircle aria-hidden="true" />
              <AlertDescription>{t(failure.key, failure.vars)}</AlertDescription>
            </Alert>
          ) : null}
          <Button type="button" variant="outline" loading={mail.isPending} onClick={() => mail.mutate()}>{t("firstPasswordSend")}</Button>
        </CardContent>
      )}
    </Card>
  );
}

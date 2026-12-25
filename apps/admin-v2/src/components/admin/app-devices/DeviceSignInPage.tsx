import { useState } from "react";
import {
  postApiV1AdminAppSignInsAllow,
  postApiV1AdminAppSignInsLookup,
  postApiV1AdminAppSignInsRefuse,
} from "@scalius/api-client/sdk";
import { SettingsCard, SettingsField } from "~/components/admin/settings/SettingsPage";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useMessages } from "~/i18n";
import { appDevicesMessages } from "~/i18n/app-devices";
import { readAdminApiError } from "~/lib/admin-api-error";
import { apiData, type ApiResult } from "~/lib/api";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { useCommand } from "~/lib/use-command";

type WaitingDevice = ApiResult<typeof postApiV1AdminAppSignInsLookup>;
type Outcome = "allowed" | "refused";

/** The code as the device shows it, without the dash. */
const typedCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);

/**
 * Lets a phone app or card reader act as this person in one app, by the code
 * the device shows. The person types it: a code in the address is never
 * read, so a link someone sends can fill in nothing. It travels in the
 * request body only.
 */
export function DeviceSignInPage() {
  const t = useMessages(appDevicesMessages);
  const [userCode, setUserCode] = useState("");
  const [device, setDevice] = useState<WaitingDevice | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [needsTwoStep, setNeedsTwoStep] = useState(false);
  const [problem, setProblem] = useState<"codeOver" | "tooMany" | "failed" | null>(null);

  const explain = (error: Error) => {
    const { status, code } = readAdminApiError(error) ?? { status: null };
    if (code === "two_step_required") setNeedsTwoStep(true);
    else setProblem(status === 404 ? "codeOver" : status === 429 ? "tooMany" : "failed");
    // A code that ended while the person was reading: back to typing one.
    if (status === 404) setDevice(null);
  };
  const lookup = useCommand({
    mutationFn: () => apiData(postApiV1AdminAppSignInsLookup({ body: { userCode } })),
    onMutate: () => setProblem(null),
    onSuccess: setDevice,
    onError: explain,
  });
  const decide = useCommand({
    mutationFn: (allow: boolean) => apiData(allow
      ? postApiV1AdminAppSignInsAllow({ body: { userCode } })
      : postApiV1AdminAppSignInsRefuse({ body: { userCode } })),
    onMutate: () => setProblem(null),
    onSuccess: (_result, allow) => setOutcome(allow ? "allowed" : "refused"),
    onError: explain,
  });
  const restart = () => {
    setUserCode("");
    setDevice(null);
    setOutcome(null);
    setNeedsTwoStep(false);
    setProblem(null);
  };
  const problemNotice = problem ? (
    <Alert variant="destructive">
      <AlertDescription>{t(problem)}</AlertDescription>
    </Alert>
  ) : null;

  let body;
  if (needsTwoStep) {
    body = (
      <SettingsCard title={t("twoStepTitle")} description={t("twoStepBody")}>
        <Button asChild className="w-fit">
          <a href={withDashboardBasePath("/admin/account")}>{t("twoStepAction")}</a>
        </Button>
      </SettingsCard>
    );
  } else if (outcome) {
    body = (
      <SettingsCard title={t(outcome)}>
        <Button type="button" variant="outline" className="w-fit" onClick={restart}>{t("another")}</Button>
      </SettingsCard>
    );
  } else if (device) {
    const names = { app: device.app.name, device: device.deviceName };
    body = (
      <SettingsCard title={t("allowTitle", names)} description={t("allowBody", names)}>
        <Alert variant="warning">
          <AlertDescription>{t("onlyYours")}</AlertDescription>
        </Alert>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body">
          <dt className="text-muted-foreground">{t("app")}</dt>
          <dd className="break-words">{device.app.name}</dd>
          <dt className="text-muted-foreground">{t("device")}</dt>
          <dd className="break-words">{device.deviceName}</dd>
        </dl>
        {problemNotice}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="ghost" disabled={decide.isPending} onClick={restart}>{t("otherCode")}</Button>
          <Button type="button" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate(false)}>{t("refuse")}</Button>
          <Button type="button" loading={decide.isPending} onClick={() => decide.mutate(true)}>{t("allow")}</Button>
        </div>
      </SettingsCard>
    );
  } else {
    body = (
      <SettingsCard title={t("enterTitle")} description={t("enterBody")}>
        <form
          method="post"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (userCode.length === 8) lookup.mutate();
          }}
        >
          <SettingsField id="device-code" label={t("code")} help={t("codeHelp")}>
            <Input
              id="device-code"
              value={userCode}
              onChange={(event) => setUserCode(typedCode(event.target.value))}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              placeholder="AB23CD45"
              autoFocus
            />
          </SettingsField>
          {problemNotice}
          <Button type="submit" className="w-full" disabled={userCode.length !== 8} loading={lookup.isPending}>{t("continue")}</Button>
        </form>
      </SettingsCard>
    );
  }

  return (
    <main className="min-h-screen bg-background px-4 py-8 text-foreground sm:py-12">
      <div className="mx-auto max-w-xl">{body}</div>
    </main>
  );
}

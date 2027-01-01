import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  postApiV1AdminAppSignInsAllow,
  postApiV1AdminAppSignInsLookup,
  postApiV1AdminAppSignInsRefuse,
} from "@scalius/api-client/sdk";
import { AuthLogo } from "~/components/admin/layout/AuthLogo";
import { SettingsCard, SettingsField } from "~/components/admin/settings/SettingsPage";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useMessages } from "~/i18n";
import { appDevicesMessages } from "~/i18n/app-devices";
import { readAdminApiError } from "~/lib/admin-api-error";
import { apiData } from "~/lib/api";
import { typedAppSignInQueryOptions } from "~/lib/api-query-options/app-sign-ins";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { useCommand } from "~/lib/use-command";

type Outcome = "allowed" | "refused";

/** A device asks every five seconds: by now it did, or the code is not one a device shows. */
const SLOW_MS = 15_000;

/** The code as the device shows it, without the dash. */
const typedCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);

/**
 * Lets a phone app or card reader act as this person in one app, by the code
 * the device shows. The person types it: a code in the address is never
 * read, so a link someone sends can fill in nothing. It travels in the
 * request body only. The device answers for itself within seconds, and the
 * person reads its app and name before they allow it.
 */
export function DeviceSignInPage() {
  const t = useMessages(appDevicesMessages);
  const [userCode, setUserCode] = useState("");
  /** The code this person typed, as the store took it. */
  const [typed, setTyped] = useState<{ id: string; at: number } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [needsTwoStep, setNeedsTwoStep] = useState(false);
  const [problem, setProblem] = useState<"codeOver" | "tooMany" | "failed" | null>(null);

  const asking = useQuery({ ...typedAppSignInQueryOptions(typed?.id ?? ""), enabled: typed !== null && outcome === null });
  const device = asking.data?.device ?? null;
  const codeOver = typed !== null && outcome === null && readAdminApiError(asking.error)?.status === 404;

  const explain = (error: Error) => {
    const { status, code } = readAdminApiError(error) ?? { status: null };
    if (code === "two_step_required") setNeedsTwoStep(true);
    else setProblem(status === 404 ? "codeOver" : status === 429 ? "tooMany" : "failed");
    // A code that ended while the person was reading: back to typing one.
    if (status === 404) setTyped(null);
  };
  const lookup = useCommand({
    mutationFn: () => apiData(postApiV1AdminAppSignInsLookup({ body: { userCode } })),
    onMutate: () => setProblem(null),
    onSuccess: ({ id }) => setTyped({ id, at: Date.now() }),
    onError: explain,
  });
  const decide = useCommand({
    mutationFn: ({ id, allow }: { id: string; allow: boolean }) => apiData(allow
      ? postApiV1AdminAppSignInsAllow({ body: { id } })
      : postApiV1AdminAppSignInsRefuse({ body: { id } })),
    onMutate: () => setProblem(null),
    onSuccess: (_result, { allow }) => setOutcome(allow ? "allowed" : "refused"),
    onError: explain,
  });
  const restart = () => {
    setUserCode("");
    setTyped(null);
    setOutcome(null);
    setNeedsTwoStep(false);
    setProblem(null);
  };
  const said = codeOver ? "codeOver" : problem ?? (asking.isError && !codeOver ? "failed" : null);
  const problemNotice = said ? (
    <Alert variant="destructive">
      <AlertDescription>{t(said)}</AlertDescription>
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
  } else if (typed && device) {
    const names = { app: device.app.name, device: device.name };
    body = (
      <SettingsCard title={t("allowTitle", names)} description={t("allowBody", names)}>
        <Alert variant="warning">
          <AlertDescription>{t("onlyYours")}</AlertDescription>
        </Alert>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body">
          <dt className="text-muted-foreground">{t("app")}</dt>
          <dd className="break-words">{device.app.name}</dd>
          <dt className="text-muted-foreground">{t("device")}</dt>
          <dd className="break-words">{device.name}</dd>
        </dl>
        {problemNotice}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="ghost" disabled={decide.isPending} onClick={restart}>{t("otherCode")}</Button>
          <Button type="button" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate({ id: typed.id, allow: false })}>{t("refuse")}</Button>
          <Button type="button" loading={decide.isPending} onClick={() => decide.mutate({ id: typed.id, allow: true })}>{t("allow")}</Button>
        </div>
      </SettingsCard>
    );
  } else if (typed && !codeOver) {
    body = (
      <SettingsCard title={t("askingTitle")} description={t(asking.dataUpdatedAt - typed.at > SLOW_MS ? "askingSlow" : "askingBody")}>
        {problemNotice}
        <Button type="button" variant="outline" className="w-fit" onClick={restart}>{t("otherCode")}</Button>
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
            if (userCode.length !== 8) return;
            setTyped(null);
            lookup.mutate();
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
    // Where the sign-in pages stand: top-anchored, so a next step never moves the heading.
    <main className="flex min-h-dvh flex-col items-center bg-background px-4 py-10 text-foreground">
      <div className="flex w-full max-w-md flex-col gap-4 sm:mt-[12vh]"><AuthLogo />{body}</div>
    </main>
  );
}

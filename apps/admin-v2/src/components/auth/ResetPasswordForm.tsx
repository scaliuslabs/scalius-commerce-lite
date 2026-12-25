import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { withDashboardBasePath } from "@/lib/dashboard-base-path";
import { storePendingTwoFactorMethods } from "@/lib/two-factor-pending";
import { useMessages } from "~/i18n";
import { authMessages, type AuthMessageKey } from "~/i18n/auth";
import { authFailureMessage, newPasswordError, readAuthFailure, type AuthMessage } from "./auth-error";
import { AuthAlert, AuthHeader, PasswordInput, linkClassName } from "./auth-ui";
import { Field } from "~/components/ui/field";
import { handOffTwoFactorSetup } from "./two-factor-setup-handoff";

type Purpose = "invite" | "reset";

/** The server's answer about the link, or `unchecked`: no answer about it arrived. */
interface LinkCheck {
  step: "form" | "expired" | "used" | "cancelled" | "missing" | "unchecked";
  purpose: Purpose;
  invite?: InviteDetails;
  failure?: AuthMessage;
}
type Step = "checking" | LinkCheck["step"] | "done";

/** What the server's refusal codes say about the link. Any other failure says nothing about it. */
const REFUSED_LINK: Readonly<Record<string, LinkCheck["step"]>> = {
  INVALID_TOKEN: "expired",
  TOKEN_USED: "used",
  TOKEN_CANCELLED: "cancelled",
  LINK_MISSING: "missing",
};

/** What an invite page tells the person: the store, who invited them and the email being set up. */
interface InviteDetails { email: string; storeName: string | null; inviterName: string | null }

function readInviteDetails(value: unknown): InviteDetails | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { email, storeName, inviterName } = value as Record<string, unknown>;
  if (typeof email !== "string") return undefined;
  return {
    email,
    storeName: typeof storeName === "string" && storeName ? storeName : null,
    inviterName: typeof inviterName === "string" && inviterName ? inviterName : null,
  };
}

/**
 * The reset or invite link carries its one-time proof in the URL fragment,
 * which the browser never sends to a server or in a Referer. It is exchanged
 * for a short-lived HttpOnly cookie, and leaves the address bar once the
 * server has answered, so a page that could not reach the server still holds
 * its link. A page without a fragment (a reload, a language switch) goes on
 * with the cookie. Only the server says a link expired. The new password is
 * then posted on its own.
 */
async function exchangeLinkProof(): Promise<LinkCheck> {
  const hash = window.location.hash;
  const fragment = new URLSearchParams(hash.slice(1));
  const invite = fragment.get("invite");
  const token = invite ?? fragment.get("token");
  const purpose: Purpose = invite ? "invite" : "reset";
  try {
    const response = await fetch(withDashboardBasePath("/api/auth/reset-session"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(token ? { token } : {}),
    });
    const body = (await response.json().catch(() => null)) as { purpose?: unknown; code?: unknown; invite?: unknown } | null;
    const refused = response.ok ? "form" : REFUSED_LINK[String(body?.code)];
    if (!refused) {
      return { step: "unchecked", purpose, failure: authFailureMessage({ status: response.status, error: body }, () => null, response.headers.get("X-Retry-After")) };
    }
    if (hash && window.location.hash === hash) window.history.replaceState(null, "", window.location.pathname);
    if (refused === "form") return { step: "form", purpose: body?.purpose === "invite" ? "invite" : "reset", invite: readInviteDetails(body?.invite) };
    // Only invites are cancelled (the owner revoked it).
    return { step: refused, purpose: refused === "cancelled" ? "invite" : purpose };
  } catch (error) {
    return { step: "unchecked", purpose, failure: authFailureMessage(error, () => null) };
  }
}

export function ResetPasswordForm() {
  const t = useMessages(authMessages);
  const navigate = useNavigate();
  const passwordRef = useRef<HTMLInputElement>(null);
  const exchange = useRef<Promise<LinkCheck> | null>(null);
  const checkedHash = useRef("");
  const [step, setStep] = useState<Step>("checking");
  const [purpose, setPurpose] = useState<Purpose>("reset");
  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<AuthMessageKey | null>(null);
  const [failure, setFailure] = useState<AuthMessage | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [inviteDetails, setInviteDetails] = useState<InviteDetails | undefined>();

  // The link's purpose is only known in the browser (it lives in the
  // fragment), so the tab title follows it once the link is checked.
  useEffect(() => {
    document.title = `${t(purpose === "invite" ? "inviteTitle" : "resetTitle")} · Scalius`;
  }, [purpose, t]);

  const check = useCallback(() => {
    // One exchange per link, even when React mounts the effect twice.
    checkedHash.current = window.location.hash;
    const current = (exchange.current ??= exchangeLinkProof());
    void current.then((result) => {
      if (exchange.current !== current) return;
      // Answered: the same link opened again is checked again.
      checkedHash.current = window.location.hash;
      setPurpose(result.purpose);
      setInviteDetails(result.invite);
      setFailure(result.failure ?? null);
      setStep(result.step);
    });
  }, []);
  const checkAgain = useCallback(() => {
    exchange.current = null;
    setStep("checking");
    check();
  }, [check]);

  useEffect(() => {
    // A new link opened in this same tab only changes the fragment.
    const onHashChange = () => {
      if (window.location.hash && window.location.hash !== checkedHash.current) checkAgain();
    };
    check();
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [check, checkAgain]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isLoading) return;
    const error = newPasswordError(password);
    setFieldError(error);
    setFailure(null);
    if (error) return passwordRef.current?.focus();

    setIsLoading(true);
    try {
      const response = await fetch(withDashboardBasePath("/api/auth/reset-password-session"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPassword: password }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (response.ok) {
        // The server signed the person in with the new password: go on to two-step
        // verification (or its first-time setup, which the dashboard guard opens).
        const result = body as {
          signedIn?: boolean;
          twoFactorRedirect?: boolean;
          twoFactorMethods?: readonly unknown[];
          twoFactorSetup?: { backupCodes?: unknown };
        } | null;
        const backupCodes = result?.twoFactorSetup?.backupCodes;
        if (result?.twoFactorRedirect) {
          storePendingTwoFactorMethods(result.twoFactorMethods);
          await navigate({ to: "/auth/two-factor", replace: true });
        } else if (result?.signedIn && Array.isArray(backupCodes) && backupCodes.every((code) => typeof code === "string")) {
          // The server started two-step setup with this password: don't ask for it again.
          handOffTwoFactorSetup(backupCodes);
          await navigate({ to: "/auth/setup-2fa", replace: true });
        } else if (result?.signedIn) {
          await navigate({ to: "/admin", replace: true });
        } else {
          setStep("done");
        }
        return;
      }
      const { code } = readAuthFailure({ status: response.status, error: body });
      const refused = REFUSED_LINK[code];
      if (refused) return setStep(refused);
      if (code === "PASSWORD_TOO_SHORT" || code === "PASSWORD_TOO_LONG") {
        setFieldError(code === "PASSWORD_TOO_SHORT" ? "passwordTooShort" : "passwordTooLong");
        return passwordRef.current?.focus();
      }
      setFailure(authFailureMessage({ status: response.status }, () => null, response.headers.get("X-Retry-After")));
    } catch (requestError) {
      setFailure(authFailureMessage(requestError, () => null));
    } finally {
      setPassword("");
      setIsLoading(false);
    }
  }

  if (step === "checking") {
    return (
      <div role="status" className="flex items-center gap-2 py-8 text-body text-muted-foreground">
        <Loader2 aria-hidden="true" className="size-4 animate-spin" />
        {t("checkingLink")}
      </div>
    );
  }

  if (step === "unchecked") {
    return (
      <div className="flex flex-col gap-6">
        <AuthHeader title={t("linkUncheckedTitle")} />
        <AuthAlert message={failure} />
        <Button type="button" className="w-full" onClick={checkAgain}>
          {t("tryAgain")}
        </Button>
      </div>
    );
  }

  if (step === "missing") {
    return (
      <div className="flex flex-col gap-6">
        <AuthHeader title={t("linkMissingTitle")} description={t("linkMissingBody")} />
        <Link to="/auth/login" className={linkClassName}>
          {t("backToSignIn")}
        </Link>
      </div>
    );
  }

  if (step === "expired") {
    return purpose === "invite" ? (
      <div className="flex flex-col gap-6">
        <AuthHeader title={t("inviteExpiredTitle")} description={t("inviteExpiredBody")} />
        <Link to="/auth/login" className={linkClassName}>
          {t("backToSignIn")}
        </Link>
      </div>
    ) : (
      <div className="flex flex-col gap-6">
        <AuthHeader title={t("linkExpiredTitle")} description={t("linkExpiredBody")} />
        <Button asChild className="w-full">
          <Link to="/auth/forgot-password">{t("requestNewLink")}</Link>
        </Button>
        <Link to="/auth/login" className={linkClassName}>
          {t("backToSignIn")}
        </Link>
      </div>
    );
  }

  if (step === "cancelled") {
    return (
      <div className="flex flex-col gap-6">
        <AuthHeader title={t("inviteCancelledTitle")} description={t("inviteCancelledBody")} />
        <Link to="/auth/login" className={linkClassName}>
          {t("backToSignIn")}
        </Link>
      </div>
    );
  }

  if (step === "used") {
    const invite = purpose === "invite";
    return (
      <div className="flex flex-col gap-6">
        <AuthHeader title={t(invite ? "inviteUsedTitle" : "linkUsedTitle")} description={t(invite ? "inviteUsedBody" : "linkUsedBody")} />
        <Button asChild className="w-full">
          <Link to="/auth/login" replace>
            {t("signIn")}
          </Link>
        </Button>
      </div>
    );
  }

  if (step === "done") {
    return (
      <div className="flex flex-col gap-6">
        <AuthHeader title={t("passwordChangedTitle")} description={t("passwordChangedBody")} />
        <Button asChild className="w-full">
          <Link to="/auth/login" replace>
            {t("signIn")}
          </Link>
        </Button>
      </div>
    );
  }

  const invite = purpose === "invite";
  const passwordMessage = fieldError ? t(fieldError) : null;
  return (
    <div className="flex flex-col gap-6">
      <AuthHeader title={t(invite ? "inviteTitle" : "resetTitle")} description={t(invite ? "inviteDescription" : "resetDescription")} />
      {invite && inviteDetails ? (
        <div className="rounded-lg border bg-muted/50 p-3 text-body">
          {inviteDetails.storeName ? (
            <p>{inviteDetails.inviterName
              ? t("inviteBy", { inviter: inviteDetails.inviterName, store: inviteDetails.storeName })
              : t("inviteJoin", { store: inviteDetails.storeName })}</p>
          ) : null}
          <p className="text-muted-foreground">{t("inviteAccount", { email: inviteDetails.email })}</p>
        </div>
      ) : null}
      <form method="post" action="/auth/reset-password" onSubmit={(event) => void handleSubmit(event)} noValidate className="flex flex-col gap-4">
        <AuthAlert message={failure} />
        <Field id="new-password" label={t(invite ? "password" : "newPassword")} error={passwordMessage} help={t("passwordHint")}>
          <PasswordInput
            ref={passwordRef}
            id="new-password"
            autoComplete="new-password"
            autoFocus
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              setFieldError(null);
            }}
          />
        </Field>
        <Button type="submit" className="w-full" loading={isLoading}>
          {t(invite ? "setUpAccount" : "savePassword")}
        </Button>
      </form>
    </div>
  );
}

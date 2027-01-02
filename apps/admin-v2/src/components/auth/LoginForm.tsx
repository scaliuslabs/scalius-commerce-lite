import { useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { authClient } from "@/lib/auth-client";
import { storePendingTwoFactorMethods } from "@/lib/two-factor-pending";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useMessages } from "~/i18n";
import { authMessages, type AuthMessageKey } from "~/i18n/auth";
import type { HandoffRefusal } from "@scalius/shared/sign-in-return";
import type { DashboardSignedOut, SignInFacts, SignInService } from "~/lib/auth-guards";
import { afterSignIn, signInServiceHref } from "~/lib/sign-in-return";
import { authFailureMessage, emailError, type AuthMessage } from "./auth-error";
import { AuthAlert, AuthHeader, PasswordInput, linkClassName } from "./auth-ui";
import { Field } from "~/components/ui/field";

/** What to read, and do, after a link from the sign-in service did not open the store. */
function refusedMessage(refused: HandoffRefusal, offers: "button" | "fields" | "nothing"): AuthMessageKey {
  switch (refused) {
    case "expired": return offers === "button" ? "linkExpiredButton" : "linkExpired";
    case "suspended": return "suspended";
    case "unavailable": return "unavailable";
    // A store that left the service is entered with a password from then on.
    case "failed": return offers === "button" ? "linkFailedButton" : offers === "fields" ? "linkFailedFields" : "linkFailed";
  }
}

/**
 * Two ways in, each saying whose it is: the store's sign-in service, for who
 * has an account there, and a password of this store, for who was invited
 * here. What this browser used last comes first; the other is one press away.
 * Without a service, or while nobody said where its sign-in begins, the page
 * is the password form alone.
 */
export function LoginForm({ signIn, signedOut, refused, next }: {
  signIn?: SignInFacts;
  /** This browser's session is gone or its person is suspended: say which, before anything is typed. */
  signedOut?: DashboardSignedOut;
  /** A link from the sign-in service did not open the store. */
  refused?: HandoffRefusal;
  /** The dashboard page sign-in returns to (validated by the route). */
  next?: string;
}) {
  const t = useMessages(authMessages);
  const service = signIn?.service?.signInUrl ? signIn.service : null;
  const notice: AuthMessage | null = refused
    ? { key: refusedMessage(refused, service ? "button" : signIn?.localLoginDisabled ? "nothing" : "fields") }
    : signedOut ? { key: signedOut === "suspended" ? "suspended" : "sessionEnded" } : null;
  const [opened, setOpened] = useState(false);
  // A refused link's words point at the button, so it stands first whatever was used last.
  const passwordFirst = signIn?.lastWay === "password" && !refused;

  if (signIn?.localLoginDisabled && !service) {
    // The operator's identity provider opens the dashboard; there is nothing to type here.
    return (
      <div className="flex flex-col gap-4">
        <AuthHeader title={t("signInTitle")} description={t("ssoDescription")} />
        <AuthAlert message={notice} />
        <p role="status" className="text-body">
          {t("ssoBody")}
        </p>
      </div>
    );
  }
  if (!service) return <PasswordLoginForm notice={notice} next={next} />;
  if ((opened || passwordFirst) && !signIn?.localLoginDisabled) {
    return <PasswordLoginForm notice={opened ? null : notice} next={next} service={service} />;
  }
  return (
    <div className="flex flex-col gap-6">
      <AuthHeader title={t("signInTitle")} description={t("signInDescription")} />
      <AuthAlert message={notice} />
      <ServiceWay service={service} next={next} first />
      {signIn?.localLoginDisabled ? null : (
        <div className="flex flex-col gap-2 border-t pt-6">
          <Button type="button" variant="outline" size="words" className="w-full" onClick={() => setOpened(true)}>
            {t("havePassword")}
          </Button>
          <p className="text-body text-muted-foreground">{t("havePasswordWho")}</p>
        </div>
      )}
    </div>
  );
}

function ServiceButton({ service, next, first = false, className = "w-full" }: { service: SignInService; next?: string; first?: boolean; className?: string }) {
  const t = useMessages(authMessages);
  return (
    <Button asChild variant={first ? "default" : "outline"} size="words" className={className}>
      <a href={signInServiceHref(service.signInUrl, next)}>{service.name ? t("signInWith", { name: service.name }) : t("signInElsewhere")}</a>
    </Button>
  );
}

/** The service's button and, in one line, who it is for. */
function ServiceWay({ service, next, first }: { service: SignInService; next?: string; first?: boolean }) {
  const t = useMessages(authMessages);
  return (
    <div className="flex flex-col gap-2">
      <ServiceButton service={service} next={next} first={first} />
      <p className="text-body text-muted-foreground">{service.name ? t("signInWithWho", { name: service.name }) : t("signInElsewhereWho")}</p>
    </div>
  );
}

function PasswordLoginForm({ notice, next, service }: {
  notice: AuthMessage | null;
  next?: string;
  /** The store's sign-in service, offered below the fields. */
  service?: SignInService;
}) {
  const t = useMessages(authMessages);
  const navigate = useNavigate();
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<{ email?: AuthMessageKey | null; password?: AuthMessageKey | null }>({});
  const [failure, setFailure] = useState<AuthMessage | null>(notice);
  const [isLoading, setIsLoading] = useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    // The form never submits natively: credentials must not reach a URL or the server as form data.
    event.preventDefault();
    if (isLoading) return;
    const errors = { email: emailError(email), password: password ? null : ("passwordRequired" as const) };
    setFieldErrors(errors);
    setFailure(null);
    if (errors.email) return emailRef.current?.focus();
    if (errors.password) return passwordRef.current?.focus();

    setIsLoading(true);
    let retryAfter: string | null = null;
    const fail = (error: unknown) => {
      const message = authFailureMessage(
        error,
        ({ status, code }) =>
          code === "BANNED_USER" ? "suspended" : status === 400 || status === 401 ? "invalidCredentials" : null,
        retryAfter,
      );
      // The same words for everybody: they say what such a password opens, never whose account there is.
      const wrong = message.key === "invalidCredentials";
      setFailure(!wrong || !service ? message
        : service.name ? { key: "invalidHere", vars: { name: service.name } } : { key: "invalidHereUnnamed" });
      setIsLoading(false);
      if (wrong) {
        setPassword("");
        passwordRef.current?.focus();
      }
    };
    try {
      const { data, error } = await authClient.signIn.email({
        email: email.trim(),
        password,
        rememberMe,
        fetchOptions: {
          onError: ({ response }) => {
            retryAfter = response.headers.get("X-Retry-After");
          },
        },
      });
      if (error) return fail(error);
      const result = data as { twoFactorRedirect?: boolean; twoFactorMethods?: readonly unknown[] } | null;
      if (result?.twoFactorRedirect) {
        storePendingTwoFactorMethods(result.twoFactorMethods);
        // The code step carries the page sign-in returns to.
        await navigate({ to: "/auth/two-factor", search: next ? { next } : {}, replace: true });
        return;
      }
      await navigate(afterSignIn(next));
    } catch (error) {
      fail(error);
    }
  }

  const emailMessage = fieldErrors.email ? t(fieldErrors.email) : null;
  const passwordMessage = fieldErrors.password ? t(fieldErrors.password) : null;
  // Once the words speak of the button, it stands beside them instead of below.
  const buttonInAlert = failure?.key === "invalidHere" || failure?.key === "invalidHereUnnamed";

  return (
    <div className="flex flex-col gap-6">
      <AuthHeader title={t("signInTitle")} description={t("signInDescription")} />
      <form method="post" action="/auth/login" onSubmit={(event) => void handleSubmit(event)} noValidate className="flex flex-col gap-4">
        <AuthAlert message={failure}>
          {service && buttonInAlert ? (
            <ServiceButton service={service} next={next} className="mt-1 max-w-full" />
          ) : null}
        </AuthAlert>
        <Field id="email" label={t("email")} error={emailMessage}>
          <Input
            ref={emailRef}
            id="email"
            type="email"
            inputMode="email"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (fieldErrors.email) setFieldErrors((current) => ({ ...current, email: null }));
            }}
            onBlur={() => {
              if (email.trim()) setFieldErrors((current) => ({ ...current, email: emailError(email) }));
            }}
          />
        </Field>
        <Field id="password" label={t("password")} error={passwordMessage}>
          <PasswordInput
            ref={passwordRef}
            id="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (fieldErrors.password) setFieldErrors((current) => ({ ...current, password: null }));
            }}
          />
        </Field>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex items-center gap-2">
            <Checkbox
              id="remember-me"
              checked={rememberMe}
              onCheckedChange={(checked) => setRememberMe(checked === true)}
            />
            <label htmlFor="remember-me" className="text-body">
              {t("keepSignedIn")}
            </label>
          </div>
          <Link to="/auth/forgot-password" className={linkClassName}>
            {t("forgotPassword")}
          </Link>
        </div>
        <Button type="submit" className="w-full" loading={isLoading}>
          {t("signIn")}
        </Button>
      </form>
      {service && !buttonInAlert ? (
        <div className="border-t pt-6">
          <ServiceWay service={service} next={next} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Sign-in layout: one card centred on the page background, the Scalius logo
 * inside it, the language switch below. Every /auth/* screen renders in the
 * card through <Outlet />.
 */
import { useEffect } from "react";
import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { AuthLogo } from "~/components/admin/layout/AuthLogo";
import { LOCALES, setLocale, useLocale, useMessages, type Locale } from "~/i18n";
import { authMessages } from "~/i18n/auth";

export const Route = createFileRoute("/auth")({
  // The bare address is the sign-in page: on its own this layout is an empty card.
  beforeLoad: ({ location }) => {
    if (/^\/auth\/?$/.test(location.pathname)) throw redirect({ to: "/auth/login" });
  },
  component: AuthLayout,
});

const KEPT = "scalius_auth_typed";
/** The name and email fields of the screen in the card: never a password, a code or a key. */
const typedFields = () => [...document.querySelectorAll<HTMLInputElement>('main input[id][autocomplete="name"], main input[id][autocomplete="username"]')];

/** Another language is another build, so choosing one reloads: what was typed comes back with it. */
function chooseLanguage(locale: Locale) {
  try {
    sessionStorage.setItem(KEPT, JSON.stringify(typedFields().map((field) => [field.id, field.value])));
  } catch {
    // Without storage the fields start empty again.
  }
  setLocale(locale);
}

function restoreTyped() {
  let kept: unknown;
  try {
    kept = JSON.parse(sessionStorage.getItem(KEPT) ?? "null");
    sessionStorage.removeItem(KEPT);
  } catch {
    return;
  }
  if (!Array.isArray(kept)) return;
  const values = new Map(kept as Array<[string, string]>);
  for (const field of typedFields()) {
    const value = values.get(field.id);
    if (!value || field.value) continue;
    // As typed: the form's own state follows its input event.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

function AuthLayout() {
  const t = useMessages(authMessages);
  const locale = useLocale();
  useEffect(restoreTyped, []);
  return (
    // Top-anchored rather than centred, so a message appearing in the card never moves its heading.
    <main className="flex min-h-dvh flex-col items-center bg-background px-4 py-10">
      <div className="w-full max-w-md sm:mt-[12vh]">
        <Card className="flex flex-col gap-6 p-6 sm:p-8">
          {/* Trimmed, so its first letter sits on the card's text edge, level with the heading. */}
          <AuthLogo />
          <Outlet />
        </Card>
        <nav aria-label={t("language")} className="mt-4 flex justify-center gap-1">
          {LOCALES.map((option) => (
            <Button
              key={option.value}
              type="button"
              variant="ghost"
              size="sm"
              lang={option.value}
              aria-pressed={locale === option.value}
              onClick={() => chooseLanguage(option.value)}
            >
              {option.label}
            </Button>
          ))}
        </nav>
      </div>
    </main>
  );
}

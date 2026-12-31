import type { ComponentProps, ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { SaveErrorBanner } from "~/components/admin/shared/SaveBar";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { translate } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";
import { Page } from "~/components/admin/resource/Page";
import { MerchantError } from "~/lib/merchant-error";

export { SettingsCard as SectionCard, SettingsField as Field } from "~/components/admin/settings/SettingsPage";

/** One page header, the save-error banner, then one column of cards (Shopify layout). */
export function OnlineStorePage({
  title,
  back,
  actions,
  presence,
  presenceKey,
  width = "settings",
  children,
}: {
  /** A page of pictures takes the room a list has. */
  width?: ComponentProps<typeof Page>["width"];
  title: ReactNode;
  /** A parent page: shows the back arrow. */
  back?: { to: "/admin/online-store/navigation"; label: string };
  actions?: ReactNode;
  presence?: ReactNode;
  presenceKey?: string;
  children: ReactNode;
}) {
  return (
    <Page width={width} className="@container space-y-4 pb-10" data-presence-root={presenceKey}>
      <div className="flex min-h-11 flex-wrap items-center gap-2 lg:pointer-fine:min-h-9">
        {back ? (
          <Link
            to={back.to}
            aria-label={back.label}
            className="-ms-2 grid size-11 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground lg:pointer-fine:size-9"
          >
            <ArrowLeft className="size-5" aria-hidden="true" />
          </Link>
        ) : null}
        <h1 className="me-auto min-w-0 text-heading-lg">{title}</h1>
        {presence}
        {actions}
      </div>
      <SaveErrorBanner />
      {children}
    </Page>
  );
}

/**
 * A web address as merchants type it: "example.com/blog" gets https://, and a
 * doubled scheme ("https://https://…") is written once.
 */
export function normalizeWebAddress(value: string): string {
  const trimmed = value.trim();
  const rest = trimmed.replace(/^(?:https?(?::\/*|\/+))+/i, "");
  if (!rest) return "";
  const insecure = /^http:\/\/(?!https?:)/i.test(trimmed);
  return `${insecure ? "http" : "https"}://${rest}`;
}

/** A full http(s) address with a real host name. */
export function isWebAddress(value: string): boolean {
  try {
    const url = new URL(normalizeWebAddress(value));
    return url.hostname.includes(".") && !/^https?$/i.test(url.hostname.split(".")[0] ?? "");
  } catch {
    return false;
  }
}

/**
 * Rethrows so the save bar keeps the edits and lists the error. After a
 * revision conflict the newer saved version is loaded under the kept edits,
 * so saving again keeps the merchant's changes.
 */
export function failSave(error: unknown, reload: () => void): never {
  if (isAdminApiConflictError(error)) {
    reload();
    throw new MerchantError(translate(onlineStoreCommonMessages, "conflict"));
  }
  throw error;
}

export { actionErrorText } from "./action-error";

import type { ComponentProps, ReactNode } from "react";
import { SaveErrorBanner } from "~/components/admin/shared/SaveBar";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { translate } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";
import { Page } from "~/components/admin/resource/Page";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { MerchantError } from "~/lib/merchant-error";

export { SettingsCard as SectionCard, SettingsField as Field } from "~/components/admin/settings/SettingsPage";

/** The page header every page has, the save-error banner, then one column of cards (Shopify layout). */
export function OnlineStorePage({
  title,
  back,
  meta,
  actions,
  primaryAction,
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
  /** One sentence under the title. */
  meta?: ReactNode;
  actions?: ReactNode;
  primaryAction?: ReactNode;
  presence?: ReactNode;
  presenceKey?: string;
  children: ReactNode;
}) {
  return (
    <Page width={width} className="@container space-y-4 pb-10" data-presence-root={presenceKey}>
      <PageHeader title={title} backTo={back?.to} backLabel={back?.label} meta={meta} presence={presence} actions={actions} primaryAction={primaryAction} />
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

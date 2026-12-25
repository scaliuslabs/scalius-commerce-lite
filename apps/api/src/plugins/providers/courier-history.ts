// App courier-history checkers as the port the merchant's order-page fraud
// check calls (`@scalius/core/modules/fraud-checker`). The lookup is advice for the
// merchant, never automatic blocking. Each operation runs through the plugin
// host, which validates both sides of the port; the port's ProviderError
// reaches the lookup, which shows its merchant-safe message.

import type { FraudProvider } from "@scalius/core/modules/fraud-checker";
import type { PluginInstallation } from "@scalius/core/modules/plugins";
import {
  ProviderError,
  declaredProviderOperations,
  qualifiedProviderId,
  type CourierHistoryInput,
  type PluginProviderDeclaration,
} from "@scalius/shared/plugins/providers";
import { appTextIn } from "@scalius/shared/plugins/reader-text";
import { readPhoneNumber } from "@scalius/core/utils/store-country";
import { withSignal, type AppProviderRuntime } from "./runtime";

/** The port takes E.164; the dashboard sends what the merchant typed or the order kept. */
async function e164(runtime: AppProviderRuntime, phone: string): Promise<string> {
  const normalized = await readPhoneNumber(runtime.db, phone);
  if (!normalized) throw new ProviderError("declined", "Enter the customer's phone number with its country code.", { code: "fraud_phone_invalid" });
  return normalized;
}

/** One app courier-history checker as the courier-history port. */
export function appCourierHistoryProvider(
  runtime: AppProviderRuntime,
  installation: PluginInstallation,
  declaration: PluginProviderDeclaration,
): FraudProvider {
  const operations = new Set(declaredProviderOperations(declaration));
  const invoke = async (operation: "check" | "testConnection", input: unknown, signal: AbortSignal | undefined): Promise<unknown> => {
    const host = await runtime.host();
    return withSignal(host.invokeProvider(installation, "courier_history", declaration.id, operation, input as never), signal);
  };
  const provider: FraudProvider = {
    id: qualifiedProviderId(installation.pluginId, declaration.id),
    label: declaration.name,
    countries: declaration.kind === "courier_history" ? declaration.countries : "any",
    check: async (input: CourierHistoryInput, { signal } = {}) =>
      invoke("check", { ...input, phone: await e164(runtime, input.phone) }, signal) as ReturnType<FraudProvider["check"]>,
  };
  if (operations.has("testConnection")) {
    provider.testConnection = async (input, { signal } = {}) => {
      const result = await (invoke("testConnection", input, signal) as ReturnType<NonNullable<FraudProvider["testConnection"]>>);
      return { ...result, message: appTextIn(result.message, runtime.language) };
    };
  }
  return provider;
}

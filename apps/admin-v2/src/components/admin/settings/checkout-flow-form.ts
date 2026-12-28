// The checkout flow document, edited by Settings → Payments and Settings → Checkout:
// apart from both pages, so neither loads the other to read it.
import {
  getApiV1AdminSettingsCheckoutFlow,
  putApiV1AdminSettingsCheckoutFlow,
} from "@scalius/api-client/sdk";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useSettingsForm } from "~/hooks/use-settings-form";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiData, type ApiResult } from "~/lib/api";
import { checkoutFlowQuery, paymentMethodsQuery } from "~/lib/api-query-options/settings-screens";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import type { SaveProblem } from "~/components/admin/shared/SaveBar";

export type CheckoutFlow = Omit<ApiResult<typeof getApiV1AdminSettingsCheckoutFlow>, "revision">;

export function useCanEditPayments() {
  return useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
}

/** The checkout flow (guest checkout, gateways, advance payment, when downloads are sent). */
export function useCheckoutFlowForm(problems?: (draft: CheckoutFlow) => SaveProblem[], label?: string) {
  const common = useMessages(settingsMessages);
  return useSettingsForm<CheckoutFlow, CheckoutFlow>({
    label,
    queryKey: checkoutFlowQuery.queryKey,
    fetchFn: checkoutFlowQuery.queryFn,
    saveFn: (draft, expectedRevision, changed) =>
      apiData(putApiV1AdminSettingsCheckoutFlow({
        body: {
          // The API asks for these four with every change.
          guestCheckoutEnabled: draft.guestCheckoutEnabled,
          checkoutMode: draft.checkoutMode,
          partialPaymentEnabled: draft.partialPaymentEnabled,
          partialPaymentAmount: draft.partialPaymentAmount,
          ...changed(({ requireFullBillingAddress, requireTermsAcceptance, autoFulfilMode }) => ({ requireFullBillingAddress, requireTermsAcceptance, autoFulfilMode })),
          expectedRevision,
        },
      })),
    resolveSavedValues: (saved) => saved,
    invalidateQueryKeys: [queryKeys.settings.checkoutReadiness(), paymentMethodsQuery.queryKey],
    defaultValues: {} as CheckoutFlow,
    errorMessage: common("saveFailed"),
    canEdit: useCanEditPayments(),
    problems,
  });
}

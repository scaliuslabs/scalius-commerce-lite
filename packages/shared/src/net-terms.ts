// The built-in invoice method's days and who may use it, without the schemas that
// check its settings (payment-terms.ts): the payment settings load no validator.

/** The net terms a merchant picks for the built-in method. */
export const NET_TERMS_DAYS = [7, 15, 30, 60] as const;
export type NetTermsDays = (typeof NET_TERMS_DAYS)[number];
export const DEFAULT_NET_TERMS_DAYS: NetTermsDays = 30;

/**
 * Who may pay by the built-in invoice (Settings → Payments). A signed-in
 * customer with one of `customerTags`, or in one of `segmentIds`, is offered
 * it; with `appsDecide`, an installed app's `checkout.payment_methods`
 * function may also allow it (`{ op: "allow" }`) for a buyer neither list
 * names. Nobody else is offered it, and a guest never is.
 */
export interface NetTermsSettings {
  dueInDays: NetTermsDays;
  customerTags: string[];
  segmentIds: string[];
  appsDecide: boolean;
}

export const NET_TERMS_TAGS_MAX = 20;
export const NET_TERMS_SEGMENTS_MAX = 10;

export const DEFAULT_NET_TERMS_SETTINGS: NetTermsSettings = {
  dueInDays: DEFAULT_NET_TERMS_DAYS,
  customerTags: [],
  segmentIds: [],
  appsDecide: false,
};

/** Whether the settings name anyone at all (an enabled method with nobody eligible offers nothing). */
export function netTermsNamesAnyone(settings: NetTermsSettings): boolean {
  return settings.customerTags.length > 0 || settings.segmentIds.length > 0 || settings.appsDecide;
}

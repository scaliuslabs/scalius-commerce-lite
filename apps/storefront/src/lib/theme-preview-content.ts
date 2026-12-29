/** The canonical, bounded data read shared by section redraws and library previews. */
import { homeSectionsShowDeliveryFacts, homeSectionRequests, homeSectionRequestsEmpty, type StorefrontSection } from "@scalius/shared/storefront-theme";
import { layoutCurrency } from "@/lib/currency";
import { getCheckoutConfig, isCheckoutConfigReadFailure, getShippingMethods, getThemePreviewHomepageSections, type LayoutData } from "@/lib/api";
import { presenceMarketCountries } from "@/lib/checkout/shipping-country";
import { buildDeliveryFacts } from "@/lib/delivery-facts";
import { resolveProductPageCopy } from "@/components/product/lib/buyer-inputs";
import { pageMoney } from "@/lib/currency";
import { automaticContent } from "@/lib/storefront-theme-context";
import { EMPTY_HOMEPAGE_SECTION_DATA, homepageContent } from "@/lib/homepage-sections";

export async function readThemePreviewContent(token: string, sections: StorefrontSection[], layout: LayoutData, presence: string | null, pageSlug?: string) {
  const data = homeSectionRequestsEmpty(homeSectionRequests(sections)) ? EMPTY_HOMEPAGE_SECTION_DATA
    : await getThemePreviewHomepageSections(token, { ...(pageSlug ? { pageSlug } : {}), sections, presence });
  if (data === null) return null;
  const { symbol: currencySymbol, code: currencyCode } = layoutCurrency(layout);
  const delivery = homeSectionsShowDeliveryFacts(sections);
  const [shippingMethods, checkoutConfig] = delivery ? await Promise.all([getShippingMethods(), getCheckoutConfig()]) : [null, null];
  if (delivery && (shippingMethods === null || checkoutConfig === null || isCheckoutConfigReadFailure(checkoutConfig))) return null;
  const facts = delivery ? buildDeliveryFacts({
    shippingMethods, checkoutConfig, returnPolicy: layout.seo?.returnPolicy, storeCopy: resolveProductPageCopy(layout.storefrontCopy),
    formatMoney: pageMoney({ code: currencyCode, symbol: currencySymbol }),
    countries: presenceMarketCountries(layout.markets, presence),
  }) : [];
  return { content: homepageContent(data, facts, automaticContent(layout), sections), currencySymbol, currencyCode };
}

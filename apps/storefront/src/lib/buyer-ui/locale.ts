import { getRuntime } from "@/lib/api/runtime";
import { pageLanguage, pageLocale } from "@/lib/store-time-zone";

/** Match Layout's language and country without another API read. */
export async function buyerUiLocaleHeaders(incoming?: Headers): Promise<Record<string, string>> {
  await getRuntime()?.layout?.catch(() => null);
  const supplied = (key: string) => {
    const value = incoming?.get(key);
    return value && /^[A-Za-z0-9-]{1,35}$/.test(value) ? value : undefined;
  };
  return { "x-storefront-language": supplied("x-storefront-language") ?? pageLanguage(), "x-storefront-locale": supplied("x-storefront-locale") ?? pageLocale() };
}

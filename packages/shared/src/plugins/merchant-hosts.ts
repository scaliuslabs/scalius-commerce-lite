// An address the merchant types for an app to send to (`merchantHosts`,
// `ui.hostField`): one exact public host over https, never a pattern. The
// dashboard's form, the API that keeps the merchant's yes and the test harness
// read it here. Zod-free, as ui-form.ts.
import { checkOutboundUrl } from "../outbound-url";

/** Hosts a merchant may agree to for one app. */
export const MERCHANT_HOSTS_MAX = 20;

const PUBLIC_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** The host an https address reaches (`host:port` for another port than 443), or null when no app may be sent there. */
export function merchantHostOf(address: string): string | null {
  const checked = checkOutboundUrl(address.trim());
  if (!checked.ok) return null;
  const host = checked.url.hostname.toLowerCase().replace(/\.$/, "");
  if (!PUBLIC_NAME.test(host)) return null;
  return checked.url.port && checked.url.port !== "443" ? `${host}:${checked.url.port}` : host;
}

/** Why a request does not go out, with what to do. */
export const merchantHostRefusal = (host: string, asks: boolean) => (asks
  ? `${host} is not in allowedHosts, and the store owner has not agreed to it: take the address with ui.hostField in a form of your admin page, and the store asks them when the form is saved.`
  : `${host} is not in the plugin's allowedHosts. For an address the merchant types: merchantHosts: true, and ui.hostField in a form.`);

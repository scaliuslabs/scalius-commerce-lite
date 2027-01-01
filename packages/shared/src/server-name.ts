import { merchantHostOf } from "./plugins/merchant-hosts";

/** The name of a server the merchant typed where no URL is meant (a mail server): a public name alone, without a port or path; null for anything else. */
export function publicServerName(typed: string): string | null {
  const name = typed.trim();
  return /[\s:/\\?#@]/.test(name) ? null : merchantHostOf(`https://${name}`);
}

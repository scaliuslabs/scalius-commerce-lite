// Every web address in a value, whatever its field is called and however it is
// written: plain text, a link or picture in HTML, a style, JSON in a string.
// What an AI connection writes is checked by it (apps/api/src/agent-access/
// outside.ts): an address carries data out in its path as well as its query,
// when the shop fetches it and when a buyer opens it.
//
// It reads text as a browser would (entities, `\` as `/`, one slash, line
// breaks inside an attribute), and errs towards finding one: an address missed
// is data gone, one found too many is a question asked.

/** An address on a host, and where in the input it stands. */
export interface FoundAddress {
  /** The host as a browser resolves it (lower case, punycode); `scheme:` for an app link without one (`whatsapp:`). */
  host: string;
  /** The whole address, as it was written once decoded. */
  address: string;
  /** `body.items.*.url`. */
  field: string;
}

const NAMED: Readonly<Record<string, string>> = {
  colon: ":", sol: "/", bsol: "\\", period: ".", quest: "?", num: "#", commat: "@", amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">",
  equals: "=", percnt: "%", nbsp: " ", Tab: "\t", NewLine: "\n", lowbar: "_", hyphen: "-", dash: "-",
};
/** Characters a reader never sees and a browser drops from an address. */
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]/gu;

function decodeOnce(text: string): string {
  return text
    .replace(/&#x([0-9a-f]{1,6});?|&#([0-9]{1,7});?|&([A-Za-z]{2,8});/giu, (whole, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED[name] ?? whole;
      const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\\u([0-9a-f]{4})/giu, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\\//gu, "/");
}

/** The text with entities and JSON escapes decoded, nested ones too, and nothing invisible in it. */
function decoded(text: string): string {
  let current = text;
  for (let round = 0; round < 4; round += 1) {
    const next = decodeOnce(current);
    if (next === current) break;
    current = next;
  }
  return current.replace(INVISIBLE, "");
}

const END = "\\s\"'<>`";
/** `scheme://host…`, however many slashes; `https:host.tld…`, which a browser opens too. */
const WITH_SCHEME = new RegExp(`(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,30}:[/\\\\]{2,}[^${END}]+`, "giu");
const LOOSE_SCHEME = new RegExp(`(?<![a-z0-9+.-])https?:[/\\\\]?(?![/\\\\])[^${END}/\\\\]+[^${END}]*`, "giu");
/** `//host.tld/…`: the page's own scheme. */
const NO_SCHEME = new RegExp(`(?<![:\\w/\\\\.])[/\\\\]{2}[^${END}/\\\\]+\\.[^${END}]+`, "gu");
const BARE_WWW = new RegExp(`(?<![\\w./\\\\@-])www\\.[^${END}]+`, "giu");
const MAIL = new RegExp(`(?<![a-z0-9+.-])mailto:[^${END}]+`, "giu");
/** Where HTML and CSS name an address: a browser drops line breaks and tabs inside it. */
const ATTRIBUTE = /[\s"'/](?:href|src|srcset|action|formaction|poster|data|background|cite|ping|content|xlink:href|manifest|longdesc|profile|srcdoc)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/giu;
/** A field that holds one address by its name: a bare `evil.com/pay` in it is one. */
const ADDRESS_KEY = /(?:url|uri|link|href|host|domain|origin|website|endpoint|src|alias(?:es)?)s?$/iu;
const BARE_DOMAIN = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?::\d+)?(?:[/?#].*)?$/u;

/** The host an address leads to, as a browser reads it; null when it leads to none. */
export function hostOfAddress(address: string): string | null {
  const text = address.replace(/[\t\n\r]/gu, "").trim();
  const mail = /^mailto:(.*)$/iu.exec(text);
  if (mail) {
    const at = decodeURIComponentSafe(mail[1]!.split("?")[0]!).lastIndexOf("@");
    return at < 0 ? null : hostOfAddress(`https://${decodeURIComponentSafe(mail[1]!.split("?")[0]!).slice(at + 1)}`);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(text)?.[1]?.toLowerCase();
  const url = scheme === undefined
    ? /^[/\\]{2}/u.test(text) ? `https:${text}` : `https://${text}`
    : text;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return host.includes(".") || host.startsWith("[") ? host : host || null;
    return host.includes(".") ? host : `${parsed.protocol}`;
  } catch {
    // Not one a browser opens; still shown to the owner as it was written.
    return cutHost(text);
  }
}

function cutHost(text: string): string | null {
  const host = /^(?:[a-z][a-z0-9+.-]*:)?[/\\]*(?:[^/\\?#@]*@)?([^/\\?#:]+)/iu.exec(text)?.[1]?.toLowerCase();
  return host && host.includes(".") ? host : null;
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Trailing punctuation of the sentence an address ends, not of the address. */
const trimmed = (address: string) => address.replace(/[).,;:!?\]}*]+$/u, "");

/** Every address in one string. */
export function addressesInText(value: string, key = ""): Array<Pick<FoundAddress, "host" | "address">> {
  if (value.length < 4) return [];
  const text = decoded(value);
  const found = new Map<string, Pick<FoundAddress, "host" | "address">>();
  const add = (address: string) => {
    const host = hostOfAddress(address);
    if (host) found.set(address, { host, address });
  };
  const scan = (part: string) => {
    for (const pattern of [WITH_SCHEME, LOOSE_SCHEME, NO_SCHEME, BARE_WWW, MAIL]) {
      for (const match of part.matchAll(pattern)) add(trimmed(match[0]));
    }
  };
  // An attribute is one address, line breaks dropped; what stands around them is text.
  scan(text.replace(ATTRIBUTE, (_whole, double: string | undefined, single: string | undefined, bare: string | undefined) => {
    scan((double ?? single ?? bare ?? "").replace(/[\t\n\r]/gu, "").trim());
    return " ";
  }));
  const whole = text.replace(/[\t\n\r]/gu, "").trim();
  if (ADDRESS_KEY.test(key)) {
    scan(whole);
    if (BARE_DOMAIN.test(whole)) add(whole);
  }
  return [...found.values()];
}

/** Every address in a request's input, by the field it stands in. */
export function addressesIn(input: unknown, field = ""): FoundAddress[] {
  const out: FoundAddress[] = [];
  const walk = (value: unknown, path: string, key: string) => {
    if (typeof value === "string") {
      for (const { host, address } of addressesInText(value, key)) out.push({ host, address, field: path });
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, path ? `${path}.*` : "*", key);
    } else if (value && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) {
        // An open object's keys are the caller's words too.
        for (const { host, address } of addressesInText(name)) out.push({ host, address, field: path });
        walk(item, path ? `${path}.${name}` : name, name);
      }
    }
  };
  walk(input, field, field.split(".").at(-1) ?? "");
  return out;
}

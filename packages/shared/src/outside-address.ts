// Every web address in a value, whatever its field is called and however it is
// written: plain text, a link or picture in HTML, a style, JSON in a string.
// What an AI connection writes is checked by it (apps/api/src/agent-access/
// outside.ts): an address carries data out in its path as well as its query,
// when the shop fetches it and when a buyer opens it.
//
// It reads text as a browser would (entities, `\` as `/`, one slash, line
// breaks inside an attribute), and errs towards finding one: an address missed
// is data gone, one found too many is a question asked.

import { isWebEnding } from "./web-endings";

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
const INVISIBLE = new RegExp(`[${[[0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0xfe00, 0xfe0f], [0xfeff, 0xfeff]]
  .map(([from, to]) => `\\u{${from!.toString(16)}}-\\u{${to!.toString(16)}}`).join("")}]`, "gu");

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
  // Full-width letters and the other full stops (`evil。com`) open as the plain ones.
  return current.replace(INVISIBLE, "").normalize("NFKC").replace(/[\u3002\uff61]/gu, ".");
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
const ATTRIBUTE = /[\s"'/](?:href|src|srcset|action|formaction|poster|data|background|cite|ping|content|xlink:href|manifest|longdesc|profile)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/giu;
/** A field that holds one address by its name: a bare `evil.com/pay` in it is one. */
const ADDRESS_KEY = /(?:url|uri|link|href|host|domain|origin|website|endpoint|src|alias(?:es)?)s?$/iu;
/**
 * A name with a dot in plain words, as a phone makes a link of it: with a
 * path (`bit.ly/3abc`, `evil.zip/pay`) under every ending there is, without
 * one only under a known ending that is not also a word or a file (`photo.zip`).
 */
const IN_WORDS = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_@/\\\\.-])((?:[\\p{L}\\p{N}][\\p{L}\\p{M}\\p{N}-]*\\.)+)([\\p{L}\\p{M}]{2,24}|xn--[a-z0-9-]{2,30})(?![\\p{L}\\p{M}\\p{N}@-])(:\\d{1,5})?([/?#][^${END}]*)?`, "giu");
const ENDINGS = new Set((
  "com net org info biz shop store online site website xyz top app dev io co me ly tv cc to gg ai link click live pro club vip page web cloud tech space fun win bet life world today " +
  "news blog media email support help services solutions company agency group center digital finance money cash pay loan credit bank trade market sale deals gift gifts icu buzz cyou sbs rest quest lol " +
  "bd in pk lk np uk us eu de fr nl ru cn hk sg my id ph th vn jp kr au nz ca br mx ar za ng ke gh eg sa ae qa tr ir ua pl it es pt se no fi dk ch at be cz gr ro hu il ws su tk ml ga cf gq pw la im is fm am sh st gl gd vc ag"
).split(" "));
/** Endings that are words of a sentence with the space forgotten ("Friday.In", "is.It"): a link only with a path. */
const ALSO_WORDS = new Set("in is it to me my at be no us am so id la".split(" "));
/** A dot put in words or set apart, which a reader closes up again: `evil(dot)com`, `evil dot com`, `evil .com/pay`. */
const DOT_IN_BRACKETS = /\s?[([{]\s?(?:dot|\.)\s?[)\]}]\s?/giu;
const DOT_AS_A_WORD = /(?<=[\p{L}\p{N}])\s{1,3}dot\s{1,3}(?=(?:com|org|info|xyz|bd)(?![\p{L}\p{N}]))/giu;
const DOT_SET_APART = /(?<=[\p{L}\p{N}])(?:\s{1,3}\.(?=(?:net(?![\p{L}\p{N}])|[a-z]{2,24}\/))|\s{0,3}\.\s{0,3}(?=(?:com|org|xyz)(?![\p{L}\p{N}])))/giu;
/** A computer's number, with a port or a path or alone. */
const IP = new RegExp(`(?<![\\p{L}\\p{N}.])((?:\\d{1,3}\\.){3}\\d{1,3})(?![\\p{L}\\p{N}]|\\.\\d)(:\\d{2,5})?([/?#][^${END}]*)?`, "gu");
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@((?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,24})/giu;
/** Digits in a row, whatever stands between them: `01999,999999`, `01999 / 999999`. */
const DIGITS = /\d(?:[^\p{L}\p{N}+]{0,3}\d)*/gu;
/** A mobile number of Bangladesh, with the country's code or without: known by its shape wherever it stands. */
const MOBILE = /^(?:(?:00)?88)?01[3-9]\d{8}$/u;
/** Any other number a phone offers to call: international, or a national one from 0 of 10 or 11 digits, spaced or not. */
const PHONE = /(?<!\d|\d[.,/-]|#)(?:\+|00)?\d(?:[\s().-]{0,2}\d){8,14}(?!\d|[,/]\d)/gu;
/** Letters that pass for digits: `O1999…`. */
const LETTER_DIGITS = /(?<!\p{L})[OoIl]+(?!\p{L})/gu;
/** Dates, times and identifiers are digits that no phone calls. */
const NOT_NUMBERS = /(?<![\w-])(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64}|[0-9a-f]{40}|[0-9a-f]{32})(?![\w-])|(?<!\d)(?:20\d\d-[01]\d-[0-3]\d(?:T[\d:.]{5,12}(?:Z|[+-]\d\d:\d\d)?)?|[0-3]\d([/.-])[0-3]\d\1(?:20[2-4]\d)|[0-2]?\d:[0-5]\d(?::[0-5]\d)?|(?:0[6-9]|1\d)\.[0-5]\d\s?[-–]\s?[0-2]\d\.[0-5]\d)(?!\d)/giu;
/** Fields of a code that is read by a machine. */
const CODE_KEY = /(?:^id|Ids?|Key|barcode|gtin)$/u;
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
    let end = parsed.hostname.length;
    while (parsed.hostname[end - 1] === ".") end -= 1;
    const host = parsed.hostname.slice(0, end).toLowerCase();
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
function trimmed(address: string): string {
  let end = address.length;
  while (end > 0 && ").,;:!?]}*".includes(address[end - 1]!)) end -= 1;
  return address.slice(0, end);
}

/** `+8801712345601` for a number a phone would call; null for any other run of digits (an order, a tracking number). */
export function callable(number: string): string | null {
  const digits = number.replace(/[^\d+]/gu, "").replace(/^00/u, "+");
  if (digits.startsWith("+")) return digits.length >= 9 && digits.length <= 16 ? digits : null;
  if (/^8801[3-9]\d{8}$/u.test(digits)) return `+${digits}`;
  if (/^01[3-9]\d{8}$/u.test(digits)) return `+88${digits}`;
  return /^0\d{9,10}$/u.test(digits) ? digits : null;
}

/** Digits of other scripts (`০১৭…`) as the ones a phone reads. */
const plainDigits = (text: string) => text.replace(/\p{Nd}/gu, (digit) => {
  const code = digit.codePointAt(0)!;
  if (code < 0x80) return digit;
  // Decimal digits stand ten in a row, from a zero whose code ends the run before.
  let zero = code;
  while (zero > code - 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
  return String((code - zero) % 10);
});

/** 0, 1, 3, 4 … or 36, 38, 40: sizes, not a number to call. */
const climbs = (parts: readonly string[]) => parts.length > 2 && parts.every((part, index) => part.length < 3 && (index === 0 || Number(part) > Number(parts[index - 1])));

/** Every number in a text that a phone would call. */
function numbersIn(words: string): string[] {
  const text = plainDigits(words).replace(NOT_NUMBERS, " x ")
    .replace(LETTER_DIGITS, (letters) => letters.replace(/[Oo]/gu, "0").replace(/[Il]/gu, "1"));
  const found: string[] = [];
  // A mobile number first, wherever it starts in a row of digits ("Pay 500 01999999999"); then what is left.
  const rest = text.replace(DIGITS, (row) => {
    const parts = [...row.matchAll(/\d+/gu)];
    let left = "";
    let kept = 0;
    for (let first = 0; first < parts.length; first += 1) {
      // A zero alone starts a number only when the whole number is spelled out or follows: "0-1,350" is a range.
      if (parts[first]![0] === "0" && parts[first + 1]?.[0] === "1" && (parts[first + 2]?.[0].length ?? 0) > 2) continue;
      let number = "";
      for (let last = first; last < parts.length && number.length < 15; last += 1) {
        number += parts[last]![0];
        if (!MOBILE.test(number)) continue;
        if (climbs(parts.slice(first, last + 1).map(([digits]) => digits))) break;
        found.push(`+880${number.slice(-10)}`);
        left += `${row.slice(kept, parts[first]!.index)} x `;
        kept = parts[last]!.index + parts[last]![0].length;
        first = last;
        break;
      }
    }
    return left + row.slice(kept);
  });
  for (const match of rest.matchAll(PHONE)) {
    if (climbs(match[0].match(/\d+/gu)!)) continue;
    const number = callable(match[0]);
    if (number) found.push(number);
  }
  return found;
}

/** Four numbers that are a computer's address, not sizes (38.40.42.44) or a version (2.0.1.0). */
function isComputer(numbers: string, followed: boolean): boolean {
  const [a, b, c, d] = numbers.split(".").map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((part) => part > 255)) return false;
  return followed || !((b - a === c - b && c - b === d - c) || Math.max(a, b, c, d) < 20);
}

/**
 * Sites where anyone can have a page, a form, a file, a script or a number of
 * their own: allowing one address there says nothing of the next.
 */
const SHARED = [
  "tel:", "mailto:", "whatsapp:", "tg:", "sms:",
  // Chat, social and video
  "wa.me", "whatsapp.com", "t.me", "telegram.me", "telegram.org", "m.me", "messenger.com", "discord.com", "discord.gg", "slack.com", "facebook.com", "fb.com", "fb.me", "instagram.com", "tiktok.com",
  "x.com", "twitter.com", "youtube.com", "youtu.be", "linkedin.com", "pinterest.com", "reddit.com", "medium.com", "linktr.ee",
  // Mail
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "icloud.com", "proton.me", "protonmail.com", "mail.ru", "yandex.ru",
  // Short links
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "is.gd", "cutt.ly", "rebrand.ly", "t.ly", "shorturl.at", "rb.gy", "ow.ly", "buff.ly", "tiny.cc", "v.gd", "lnkd.in", "qr.ae", "s.id",
  // Forms, documents, files
  "google.com", "forms.gle", "goo.gle", "googleusercontent.com", "googleapis.com", "office.com", "sharepoint.com", "onedrive.com", "1drv.ms", "typeform.com", "jotform.com", "surveymonkey.com", "tally.so", "formspree.io", "getform.io",
  "airtable.com", "notion.so", "notion.site", "dropbox.com", "dropboxusercontent.com", "box.com", "wetransfer.com", "mediafire.com", "mega.nz", "imgur.com", "ibb.co", "postimg.cc", "cloudinary.com", "pastebin.com", "canva.com", "canva.site",
  // Hooks and tunnels
  "zapier.com", "make.com", "integromat.com", "n8n.cloud", "pipedream.net", "ifttt.com", "webhook.site", "requestbin.com", "requestcatcher.com", "beeceptor.com", "hookdeck.com", "ngrok.io", "ngrok.app", "ngrok-free.app", "trycloudflare.com", "loca.lt", "burpcollaborator.net", "oast.fun", "interact.sh",
  // Hosting and storage where each customer gets a name
  "workers.dev", "pages.dev", "r2.dev", "vercel.app", "netlify.app", "github.io", "githubusercontent.com", "github.com", "gitlab.io", "herokuapp.com", "onrender.com", "railway.app", "fly.dev", "deno.dev", "glitch.me", "replit.app", "repl.co", "surge.sh", "web.app", "firebaseapp.com",
  "firebaseio.com", "appspot.com", "run.app", "cloudfunctions.net", "amazonaws.com", "cloudfront.net", "on.aws", "azurewebsites.net", "windows.net", "azureedge.net", "azurefd.net", "digitaloceanspaces.com", "ondigitalocean.app", "backblazeb2.com", "supabase.co", "blogspot.com", "wordpress.com",
  "wixsite.com", "weebly.com", "webflow.io", "myshopify.com", "godaddysites.com", "carrd.co", "000webhostapp.com", "bkash.com",
];

/** Whether anyone can have an address of their own on this host. */
export function isSharedHost(host: string): boolean {
  return /^[a-z][a-z0-9+.-]*:$/u.test(host) || SHARED.some((shared) => host === shared || host.endsWith(`.${shared}`));
}

export interface AddressSearch {
  /** The field's own name: one that holds an address may hold a bare domain. */
  key?: string;
  /** Words a buyer reads on a phone: numbers to call and email addresses count. */
  contacts?: boolean;
}

/** Every address in one string. */
export function addressesInText(value: string, { key = "", contacts = false }: AddressSearch = {}): Array<Pick<FoundAddress, "host" | "address">> {
  if (value.length < 4) return [];
  const text = decoded(value);
  const found = new Map<string, Pick<FoundAddress, "host" | "address">>();
  const add = (address: string) => {
    const host = hostOfAddress(address);
    if (host) found.set(address, { host, address });
  };
  /** Takes the addresses out of a text, and returns the words left. */
  const scan = (part: string): string => [WITH_SCHEME, LOOSE_SCHEME, NO_SCHEME, BARE_WWW, MAIL].reduce((rest, pattern) => rest.replace(pattern, (address) => {
    add(trimmed(address));
    return " ";
  }), part);
  let dialled = "";
  // An attribute is one address, line breaks dropped; what stands around them is text.
  const around = scan(text.replace(ATTRIBUTE, (_whole, double: string | undefined, single: string | undefined, bare: string | undefined) => {
    const left = scan((double ?? single ?? bare ?? "").replace(/[\t\n\r]/gu, "").trim());
    // A link that calls or texts holds a number as words do.
    if (/^\s*(?:tel|sms|smsto|callto):/iu.test(left)) dialled += ` x ${decodeURIComponentSafe(left)}`;
    return " ";
  }));
  // What a phone makes a link of in plain words. Tags are not words.
  const words = around.replace(/<[^<>]*>/gu, " ");
  const closed = words.replace(DOT_IN_BRACKETS, ".").replace(DOT_AS_A_WORD, ".").replace(DOT_SET_APART, ".");
  const unlinked = closed.replace(IN_WORDS, (link, _name, ending: string, _port, path: string | undefined) => {
    if (!(path ? isWebEnding(ending.toLowerCase()) : ENDINGS.has(ending.toLowerCase()) && !ALSO_WORDS.has(ending.toLowerCase()))) return link;
    add(trimmed(link));
    return " x ";
  });
  for (const match of plainDigits(closed).matchAll(IP)) {
    if (isComputer(match[1]!, match[2] !== undefined || match[3] !== undefined)) add(trimmed(match[0]));
  }
  if (contacts) {
    for (const match of closed.matchAll(EMAIL)) found.set(`mailto:${match[0].toLowerCase()}`, { host: match[1]!.toLowerCase(), address: `mailto:${match[0].toLowerCase()}` });
    if (!CODE_KEY.test(key)) for (const number of numbersIn(unlinked + dialled)) found.set(`tel:${number}`, { host: "tel:", address: `tel:${number}` });
  }
  const whole = text.replace(/[\t\n\r]/gu, "").trim();
  if (ADDRESS_KEY.test(key)) {
    scan(whole);
    if (BARE_DOMAIN.test(whole)) add(whole);
  }
  return [...found.values()];
}

/** Every address in a request's input, by the field it stands in. */
export function addressesIn(input: unknown, field = "", contacts: (field: string) => boolean = () => false): FoundAddress[] {
  const out: FoundAddress[] = [];
  const walk = (value: unknown, path: string, key: string) => {
    if (typeof value === "string") {
      for (const { host, address } of addressesInText(value, { key, contacts: contacts(path) })) out.push({ host, address, field: path });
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

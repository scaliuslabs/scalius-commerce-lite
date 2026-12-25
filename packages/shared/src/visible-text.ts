// Text a person is asked to approve, with nothing in it they cannot see: a
// character that draws nothing, or that turns the direction of what follows,
// stands as its code (U+202E). And web addresses that are not what they look
// like: a host in another alphabet, by the name the browser really opens.

/** Code point ranges that draw nothing or only a gap, beside the classes below. */
const BLANK: ReadonlyArray<readonly [number, number]> = [
  [0xa0, 0xa0], [0x34f, 0x34f], [0x115f, 0x1160], [0x1680, 0x1680], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x2000, 0x200a], [0x202f, 0x202f],
  [0x205f, 0x205f], [0x2800, 0x2800], [0x3000, 0x3000], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xffa0, 0xffa0], [0xe0100, 0xe01ef],
];
const hex = (code: number) => `\\u{${code.toString(16)}}`;
/** Draws nothing or only a gap, or changes the direction of what follows. Line breaks and tabs are layout, and stay. */
const HIDDEN = new RegExp(`[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}${BLANK.map(([from, to]) => `${hex(from)}-${hex(to)}`).join("")}]`, "gu");
/** A joiner that shapes the letter before it (Bangla, Arabic script), or an emoji's parts: seen in what it does. */
const JOINER_SEEN = /(?:\p{Script=Bengali}|\p{Script=Devanagari}|\p{Script=Arabic}|\p{Script=Gurmukhi}|\p{Script=Tamil}|\p{Script=Telugu}|\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?)$/u;
const JOINERS = new Set(["\u200c", "\u200d"]);

export interface TextPart {
  text: string;
  /** A character that would not be seen: `text` is its code. */
  hidden?: true;
}

/** The text in parts, every unseen character as its code. */
export function visibleParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let from = 0;
  for (const match of text.matchAll(HIDDEN)) {
    const character = match[0];
    const at = match.index!;
    if (character === "\n" || character === "\t") continue;
    if (character === "\r" && text[at + 1] === "\n") {
      parts.push({ text: text.slice(from, at) });
      from = at + 1;
      continue;
    }
    if ((JOINERS.has(character) || character === "\ufe0f") && JOINER_SEEN.test(text.slice(Math.max(0, at - 4), at))) continue;
    if (character === "\ufe0f" && /\p{Emoji}$/u.test(text.slice(Math.max(0, at - 2), at))) continue;
    parts.push({ text: text.slice(from, at) }, { text: `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`, hidden: true });
    from = at + character.length;
  }
  parts.push({ text: text.slice(from) });
  return parts.filter((part) => part.text !== "");
}

/** The text on one plain line of characters, every unseen one as ⟨U+202E⟩. */
export function visibleText(text: string): string {
  return visibleParts(text).map((part) => part.hidden ? `⟨${part.text}⟩` : part.text).join("");
}

export interface ForeignHost {
  /** As it is written. */
  shown: string;
  /** What a browser opens: `xn--…`. */
  opens: string;
  /** One word of it mixes alphabets (`pаypal`, with a Cyrillic а). */
  mixed: boolean;
}

/** Anything that reads as a host name with a letter outside ASCII, or already in its `xn--` form. */
const HOST = /(?:[\p{L}\p{N}\p{M}-]+\.)+(?:xn--[a-z0-9-]+|[\p{L}\p{M}]{2,})/giu;
const SCRIPTS = ["Latin", "Cyrillic", "Greek", "Armenian", "Hebrew", "Arabic", "Bengali", "Devanagari", "Han", "Hiragana", "Katakana", "Hangul", "Thai", "Cherokee", "Georgian"]
  .map((script) => new RegExp(`\\p{Script=${script}}`, "u"));

/** The hosts in a text that are not plain ASCII letters: shown beside what they really open. */
export function foreignHosts(text: string): ForeignHost[] {
  const found = new Map<string, ForeignHost>();
  for (const [shown] of text.matchAll(HOST)) {
    if (/^[\x20-\x7e]*$/.test(shown) && !/(?:^|\.)xn--/i.test(shown)) continue;
    let opens: string;
    try {
      opens = new URL(`https://${shown}`).hostname;
    } catch {
      continue;
    }
    if (!/(?:^|\.)xn--/.test(opens)) continue;
    const mixed = shown.split(".").some((word) => SCRIPTS.filter((script) => script.test(word)).length > 1);
    found.set(shown, { shown, opens, mixed });
  }
  return [...found.values()];
}

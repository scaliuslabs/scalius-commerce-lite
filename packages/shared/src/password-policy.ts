// What a staff password must be, the same words for the API and the dashboard.
//
// Twelve characters is the floor, so a well-known password that long is made
// of well-known pieces: a word, a keyboard row, a count, a year, or the shop's
// own name ("Password1234", "qwertyuiop12", "dhaka-shop-2026"). It is refused
// when a few such pieces explain all of it, which finds the ones no list of
// whole passwords holds, with the short word list below and nothing fetched.
import { toLatinDigits } from "./phone-input";

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export type PasswordProblem = "tooShort" | "tooLong" | "common" | "personal";

/** The names a password must not be built from: the shop's, the person's, their email's. */
export interface PasswordOwner {
  email?: string | null;
  name?: string | null;
  storeName?: string | null;
}

/** Fewer pieces than this and the password is guessed among the first. An unknown letter is a piece of its own. */
const PIECES_NEEDED = 5;

const COMMON_WORDS = `
password passwort passwd pass word admin administrator root user guest test demo temp default login signin welcome hello
letmein changeme change new old the our secret private master access qwerty qwertz azerty asdf zxcv iloveyou loveyou love lovely baby angel
princess prince sunshine shadow superman batman spider dragon monkey tiger lion eagle flower butterfly football baseball
basketball cricket soccer hockey summer winter spring autumn january february march april june july august september october
november december monday friday sunday google facebook youtube whatsapp instagram twitter amazon microsoft windows apple iphone
samsung android internet computer laptop mobile phone network server system shop shopping store business company office
manager owner boss staff sales market money taka dollar bank bitcoin gold silver diamond rich lucky happy forever freedom
whatever nothing trustno starwars pokemon naruto michael jordan jennifer jessica daniel thomas robert charlie george
bangladesh bangla bengal dhaka chattogram chittagong sylhet khulna rajshahi barishal rangpur gazipur gulshan banani uttara
india pakistan london america canada australia amar sonar tomar bhalo bhalobashi ami tumi jaan jibon shona allah bismillah
alhamdulillah mashallah muhammad mohammad mohammed ahmed islam rahman hossain hasan khan scalius
`.trim().split(/\s+/);

/** Keys beside each other, along the rows and down the columns. */
const KEYBOARD = ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm", "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p"]
  .flatMap((row) => [row, [...row].reverse().join("")]);

/** "p@ssw0rd" as it is read. */
const READ_AS: Readonly<Record<string, string>> = { "@": "a", "4": "a", "3": "e", "1": "i", "!": "i", "0": "o", "$": "s", "5": "s", "7": "t" };

const wordsOf = (text: string | null | undefined): string[] => {
  const words = (text ?? "").toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => [...word].length >= 3);
  return words;
};

/** The names of the owner, each word and written together ("dhaka", "shop", "dhakashop"). */
function ownWords(owner: PasswordOwner): string[] {
  const [mailbox, domain] = (owner.email ?? "").split("@");
  return [mailbox, domain?.split(".")[0], owner.name, owner.storeName].flatMap((text) => {
    const words = wordsOf(text);
    return words.length > 1 ? [...words, words.join("")] : words;
  });
}

/** How far a run of one step goes from `at`: "aaaa", "3456", "dcba". */
function runLength(text: string, at: number): number {
  const step = text.charCodeAt(at + 1) - text.charCodeAt(at);
  if (!(Math.abs(step) <= 1)) return 1;
  let end = at + 1;
  while (end + 1 < text.length && text.charCodeAt(end + 1) - text.charCodeAt(end) === step) end += 1;
  return end - at + 1;
}

function keyboardLength(text: string, at: number): number {
  let longest = 1;
  for (const row of KEYBOARD) {
    for (let from = row.indexOf(text[at]!); from !== -1; from = row.indexOf(text[at]!, from + 1)) {
      let length = 1;
      while (at + length < text.length && from + length < row.length && text[at + length] === row[from + length]) length += 1;
      longest = Math.max(longest, length);
    }
  }
  return longest;
}

/** Why a new password is refused, or null. `owner` names what it must not be built from. */
export function passwordProblem(password: string, owner: PasswordOwner = {}): PasswordProblem | null {
  if (password.length < PASSWORD_MIN_LENGTH) return "tooShort";
  if (password.length > PASSWORD_MAX_LENGTH) return "tooLong";
  const plain = toLatinDigits(password).toLowerCase();
  const read = plain.replace(/[@431!0$57]/g, (mark) => READ_AS[mark]!);
  const own = ownWords(owner);
  const longest = (words: readonly string[], at: number) =>
    words.reduce((most, word) => (word.length > most && (plain.startsWith(word, at) || read.startsWith(word, at)) ? word.length : most), 0);
  const pieces = new Set<string>();
  let personal = false;
  for (let at = 0; at < plain.length;) {
    const named = longest(own, at);
    const known = Math.max(named, longest(COMMON_WORDS, at), runLength(plain, at), keyboardLength(plain, at), /^(?:19|20)\d\d/.test(plain.slice(at)) ? 4 : 0);
    // A mark between pieces adds nothing a guesser does not try.
    if (known < 3 && !/[\p{L}\p{N}\uD800-\uDFFF]/u.test(plain[at]!)) { at += 1; continue; }
    const length = known < 3 ? 1 : known;
    if (named > 0 && named === length) personal = true;
    pieces.add(plain.slice(at, at + length));
    if (pieces.size >= PIECES_NEEDED) return null;
    at += length;
  }
  return personal ? "personal" : "common";
}

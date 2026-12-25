// One name, two scripts and many spellings: a store holds "Rahim" and
// "রহিম", "Akter" and "Aktar", and staff type whichever they heard. A typed
// word is searched under each spelling it may be stored in, worked out here
// from the word alone: nothing is written for it, so a store that never
// searches this way pays nothing. The word as typed always comes first.

/** The spellings one word is searched under, at most: each is one index range. */
export const MAX_SPELLINGS = 16;

/**
 * The commonest name words of Bangladesh, whose spellings follow no rule. A
 * word belongs once; the first Latin and the first Bangla spelling are the usual ones.
 */
const COMMON_NAMES: readonly (readonly string[])[] = [
  "akter aktar akther akhter akhtar আক্তার আখতার", "ahmed ahmad ahamed আহমেদ আহমদ আহাম্মেদ", "ali aly আলী আলি",
  "alam আলম", "amin ameen আমিন আমীন", "anwar anowar anwer আনোয়ার", "ashraf আশরাফ", "ayesha aisha ayesa আয়েশা", "aziz azij আজিজ",
  "babu বাবু", "banu বানু", "barua boruya বড়ুয়া", "begum begom বেগম", "bibi বিবি", "biswas bishwas বিশ্বাস",
  "chowdhury choudhury chaudhuri choudhuri chowdhuri chawdhury চৌধুরী চৌধুরি", "das দাস", "debnath দেবনাথ", "brishti bristi বৃষ্টি", "dey de দে",
  "faruk faruq farooq farouk ফারুক", "fatema fatima ফাতেমা ফাতিমা", "ferdous ferdaus firdaus ফেরদৌস ফেরদাউস", "ghosh ঘোষ",
  "habib হাবিব", "haque hoque huq haq hoq হক", "hasan hassan হাসান", "hossain hossen hosen hussain hossein হোসেন হোসাইন হুসাইন",
  "ibrahim ইব্রাহিম ইব্রাহীম", "islam ইসলাম", "jahan জাহান", "jewel juel জুয়েল", "jannat jannatul জান্নাত জান্নাতুল", "kabir kobir কবির কবীর",
  "kamal কামাল", "karim korim kareem করিম করীম", "khan খান", "khatun khatoon খাতুন", "khalid khaled খালেদ খালিদ", "krishna কৃষ্ণ কৃষ্ণা",
  "mahmud mahmood মাহমুদ", "malek malik মালেক মালিক", "mia miah mya miya মিয়া মিঞা", "mitu মিতু",
  "mohammad mohammed muhammad mohammod mohammud মোহাম্মদ মুহাম্মদ মোহাম্মাদ মোঃ", "molla mollah মোল্লা", "mostafa mustafa মোস্তফা মুস্তাফা",
  "nahar নাহার", "nayeem naim nayem নাঈম নাইম", "nasrin nasreen নাসরিন নাসরীন", "nusrat nushrat নুসরাত", "parvin parveen parbin পারভীন পারভিন", "paul pal পাল",
  "rahman rohman rahaman রহমান", "rahim rohim raheem রহিম রহীম", "rashid rashed rasheed রশিদ রাশেদ রশীদ", "roy ray rai রায়",
  "saha সাহা", "sarkar sarker সরকার", "sen সেন", "shaha shah শাহ", "shahin shaheen শাহিন শাহীন",
  "sheikh shaikh sheik shekh শেখ", "siddique siddiqui siddik siddiq সিদ্দিক সিদ্দিকী", "sikder shikder sikdar সিকদার শিকদার",
  "sultana সুলতানা", "swapna shopna স্বপ্না", "talukder talukdar তালুকদার", "uddin udden উদ্দিন উদ্দীন", "yasmin yeasmin yesmin iasmin ইয়াসমিন ইয়াসমীন",
  "yusuf eusuf yousuf ইউসুফ", "zaman jaman জামান",
].map((names) => names.normalize("NFC").split(" "));

/** A sound's possible letters, the likeliest first. */
type Letters = readonly string[];

const BANGLA_CONSONANTS: Record<string, Letters> = {
  "ক": ["k"], "খ": ["kh"], "গ": ["g"], "ঘ": ["gh"], "ঙ": ["ng"], "চ": ["ch"], "ছ": ["ch", "s"], "জ": ["j", "z"], "ঝ": ["jh"], "ঞ": ["n"],
  "ট": ["t"], "ঠ": ["th"], "ড": ["d"], "ঢ": ["dh"], "ণ": ["n"], "ত": ["t"], "থ": ["th"], "দ": ["d"], "ধ": ["dh"], "ন": ["n"],
  "প": ["p"], "ফ": ["f", "ph"], "ব": ["b"], "ভ": ["v", "bh"], "ম": ["m"], "য": ["j", "z"], "র": ["r"], "ল": ["l"],
  "শ": ["sh", "s"], "ষ": ["sh", "s"], "স": ["s", "sh"], "হ": ["h"], "ৎ": ["t"], "ং": ["ng", "n"], "ঃ": [""], "ঁ": [""],
};
const BANGLA_VOWELS: Record<string, Letters> = {
  "া": ["a"], "ি": ["i", "ee"], "ী": ["i", "ee"], "ু": ["u", "oo"], "ূ": ["u", "oo"], "ৃ": ["ri"], "ে": ["e"], "ৈ": ["oi", "ai"], "ো": ["o"], "ৌ": ["ou", "ow"],
  "অ": ["a", "o"], "আ": ["a"], "ই": ["i"], "ঈ": ["i"], "উ": ["u"], "ঊ": ["u"], "এ": ["e"], "ঐ": ["oi"], "ও": ["o"], "ঔ": ["ou"],
};
const NUKTA = "\u09BC";
const JOINER = "\u09CD";

function latinSounds(word: string): Letters[] {
  const sounds: Letters[] = [];
  const letters = Array.from(word);
  for (let at = 0; at < letters.length; at += 1) {
    const letter = letters[at]!;
    const vowel = BANGLA_VOWELS[letter];
    if (vowel) {
      sounds.push(vowel);
      continue;
    }
    let consonant = BANGLA_CONSONANTS[letter];
    if (!consonant) continue;
    if (letters[at + 1] === NUKTA) {
      // ড় and ঢ় are an r; য় is a y, or only joins two vowels ("Riya", "Ria").
      consonant = letter === "য" ? ["y", ""] : ["r"];
      at += 1;
    } else if (letters[at - 1] === JOINER && letter === "য") consonant = ["", "y"];
    else if (letters[at - 1] === JOINER && letter === "ব") consonant = ["b", "w", ""];
    sounds.push(consonant);
    const next = letters[at + 1];
    // The vowel no sign writes: an a or an o inside the word, none at its end.
    if (next !== undefined && next !== JOINER && !BANGLA_VOWELS[next] && !"ংঃঁৎ".includes(next) && !"ংঃঁৎ".includes(letter)) sounds.push(["a", "o", ""]);
    else if (next && "ংঁ".includes(next)) sounds.push(["a", "o"]);
  }
  return sounds;
}

/** Latin letters to Bangla, the longest run first. */
const LATIN_CONSONANTS: ReadonlyArray<readonly [string, Letters]> = [
  ["chh", ["ছ"]], ["ksh", ["ক্ষ"]], ["sh", ["শ", "স"]], ["ch", ["চ", "ছ"]], ["th", ["থ", "ত"]], ["dh", ["ধ"]], ["kh", ["খ"]], ["gh", ["ঘ"]], ["bh", ["ভ"]],
  ["ph", ["ফ"]], ["jh", ["ঝ"]], ["ng", ["ং", "ঙ"]], ["b", ["ব"]], ["c", ["ক"]], ["d", ["দ", "ড"]], ["f", ["ফ"]], ["g", ["গ"]], ["h", ["হ"]], ["j", ["জ", "য"]],
  ["k", ["ক"]], ["l", ["ল"]], ["m", ["ম"]], ["n", ["ন"]], ["p", ["প"]], ["q", ["ক"]], ["r", ["র"]], ["s", ["স", "শ"]], ["t", ["ত", "ট"]], ["v", ["ভ"]],
  ["w", ["ও"]], ["x", ["ক্স"]], ["y", [`য${NUKTA}`]], ["z", ["জ", "য"]],
];
/** Each vowel run as a sign after a consonant, and as a letter where a word or a second vowel begins. */
const LATIN_VOWELS: ReadonlyArray<readonly [string, sign: Letters, letter: Letters]> = [
  ["ee", ["ী", "ি"], ["ঈ", "ই"]], ["oo", ["ু", "ূ"], ["উ"]], ["ou", ["ৌ"], ["ঔ"]], ["ow", ["ৌ"], ["ঔ"]], ["oi", ["ৈ"], ["ঐ"]],
  ["a", ["া", ""], [`য${NUKTA}া`]], ["i", ["ি", "ী"], ["ই"]], ["u", ["ু", "ূ"], ["উ"]], ["e", ["ে"], ["এ"]], ["o", ["", "ো"], ["ও"]],
];
const WORD_START: Record<string, Letters> = { a: ["আ", "অ"], o: ["ও", "অ"] };

function banglaSounds(word: string): Letters[] {
  const sounds: Letters[] = [];
  let before: "start" | "consonant" | "vowel" = "start";
  let last = "";
  for (let at = 0; at < word.length;) {
    const vowel = LATIN_VOWELS.find(([run]) => word.startsWith(run, at));
    if (vowel) {
      sounds.push(before === "consonant" ? vowel[1] : before === "start" ? WORD_START[vowel[0]] ?? vowel[2] : vowel[2]);
      before = "vowel";
      at += vowel[0].length;
      continue;
    }
    const consonant = LATIN_CONSONANTS.find(([run]) => word.startsWith(run, at));
    if (!consonant) return [];
    // Two consonants with no vowel between: the same one twice is always joined, others either way.
    if (before === "consonant") sounds.push(last === consonant[0] ? [JOINER] : ["", JOINER]);
    sounds.push(consonant[1]);
    before = "consonant";
    last = consonant[0];
    at += consonant[0].length;
  }
  return sounds;
}

/** The likeliest whole words of a run of sounds: each step keeps the best few. */
function likeliest(sounds: readonly Letters[], limit: number): string[] {
  let words = [{ text: "", cost: 0 }];
  for (const letters of sounds) {
    words = words.flatMap(({ text, cost }) => letters.map((letter, index) => ({ text: text + letter, cost: cost + index })))
      .sort((left, right) => left.cost - right.cost).slice(0, limit);
  }
  return words.map(({ text }) => text);
}

const isBangla = (word: string) => /^[\u0980-\u09FF]+$/u.test(word);
const isLatin = (word: string) => /^[a-z]+$/.test(word);

/**
 * The spellings a typed word is searched under, itself first: the known ones
 * of a common name it is or begins (three letters at least), then the other
 * script's, spelled by its sounds. A word of neither script stays as it is.
 */
export function nameSpellings(typed: string): string[] {
  const word = typed.normalize("NFC").toLowerCase();
  const bangla = isBangla(word);
  if (word.length < (bangla ? 2 : 3) || (!bangla && !isLatin(word))) return [typed];
  const known = COMMON_NAMES.filter((names) => names.some((name) => name === word || (word.length >= 3 && name.startsWith(word))));
  const spelled = likeliest(bangla ? latinSounds(word) : banglaSounds(word), MAX_SPELLINGS);
  // The whole name typed: its own spellings lead. A beginning of several names shares the room.
  const exact = known.filter((names) => names.includes(word));
  const all = [...exact.flat(), ...spelled.slice(0, MAX_SPELLINGS / 2), ...known.flat(), ...spelled];
  // A spelling that only lengthens another finds nothing more: each is searched as a beginning.
  const kept: string[] = [typed];
  for (const spelling of all) {
    if (kept.length >= MAX_SPELLINGS) break;
    if (spelling.length > 1 && !kept.some((other) => spelling.startsWith(other))) kept.push(spelling);
  }
  return kept;
}

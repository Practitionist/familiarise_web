/**
 * Scores the bank's registered holder name against the name on the expert's PAN, 0 to 100,
 * deterministically and without a vendor call. RazorpayX's own `name_match_score` compares
 * against whatever name we sent it, so it never decides anything here.
 */

/** The name an expert states on their PAN, as it is stored and compared: trimmed, with single spaces. */
export function normalisePanHolderName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

/** At or above this score an account is verified without anyone looking at it. */
export const NAME_MATCH_AUTO_VERIFY_MIN = 85;
/** At or above this score (and below the automatic line) an administrator decides; below it a document is needed too. */
export const NAME_MATCH_REVIEW_MIN = 60;

type HolderNameCheck =
  "AWAITING_PAN_NAME" | "MATCHED" | "NEEDS_REVIEW" | "REFUSED";

/** Honorifics, dropped wherever they stand unless the name is nothing else; KUMARI is also a surname, so it counts. */
const HONORIFICS = new Set([
  "MR",
  "MRS",
  "MS",
  "MISS",
  "DR",
  "SHRI",
  "SRI",
  "SMT",
]);
/** Words that make a name a joint or relationship account; these accounts always need a document. */
const JOINT_WORDS = new Set(["AND", "OR", "JOINT", "JT"]);
/** "&" or "/" anywhere, which also covers S/O, D/O, W/O and C/O. */
const JOINT_SIGN = /[&/]/;
const RELATION_MARKER = /\b[WSDC]\s*\/\s*O\b/g;
/** Words that make a name a business's or a family entity's. */
const BUSINESS_WORDS = new Set([
  "ENTERPRISE",
  "ENTERPRISES",
  "TRADERS",
  "TRADING",
  "PVT",
  "PRIVATE",
  "LTD",
  "LIMITED",
  "LLP",
  "CO",
  "COMPANY",
  "CORP",
  "CORPORATION",
  "SOLUTIONS",
  "SERVICES",
  "INDUSTRIES",
  "AGENCY",
  "ASSOCIATES",
  "CONSULTANTS",
  "CONSULTANCY",
  "VENTURES",
  "STUDIO",
  "STUDIOS",
  "FIRM",
  "HUF",
  "TRUST",
  "FOUNDATION",
  "INC",
  "SONS",
]);
const VOWELS = new Set(["A", "E", "I", "O", "U", "Y"]);

/** Similarities in tenths, so totals add and compare exactly. */
const EXACT = 10;
/** A spelling that differs by one extra vowel or one doubled letter. */
const SPELLING_VARIANT = 9;
/** An initial, an abbreviation, or one other letter changed. */
const PARTIAL = 5;

interface ParsedName {
  words: string[];
  joint: boolean;
  business: boolean;
}

/**
 * Upper-cased words with punctuation, honorifics and joint words dropped. NFKC first, so a
 * full-width or other compatibility form of a letter, a space, "&" or "/" reads as its ASCII form.
 */
function parseHolderName(name: string): ParsedName {
  const upper = name.normalize("NFKC").toUpperCase();
  const all = upper
    .replace(RELATION_MARKER, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
  const named = all.filter((word) => !JOINT_WORDS.has(word));
  const words = named.every((word) => HONORIFICS.has(word))
    ? named
    : named.filter((word) => !HONORIFICS.has(word));
  return {
    words,
    joint: JOINT_SIGN.test(upper) || all.some((word) => JOINT_WORDS.has(word)),
    business: all.some((word) => BUSINESS_WORDS.has(word)),
  };
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length];
}

/** True when `long` is `short` with one vowel added or one letter doubled. */
function isSpellingVariant(short: string, long: string): boolean {
  if (long.length !== short.length + 1 || short.length < 3) return false;
  for (let i = 0; i < long.length; i++) {
    if (long.slice(0, i) + long.slice(i + 1) !== short) continue;
    const extra = long[i];
    if (VOWELS.has(extra) || extra === long[i - 1] || extra === long[i + 1])
      return true;
  }
  return false;
}

/**
 * True when `long` is `short` with one vowel added at the front or the end, as AMITA and AMIT, or
 * ANIL and NIL: often another person's name. A doubled first vowel (AAMIR, AMIR) is a spelling.
 */
function isEdgeVowelVariant(short: string, long: string): boolean {
  if (long.length !== short.length + 1) return false;
  const atEnd = long.startsWith(short) && VOWELS.has(long.at(-1) ?? "");
  const atFront =
    long.endsWith(short) && VOWELS.has(long[0]) && long[0] !== long[1];
  return atEnd || atFront;
}

/** Two ways of writing one vowel sound in a romanised Indian name. */
const LONG_VOWEL_SPELLINGS = new Map([
  ["I", "EE"],
  ["U", "OO"],
]);

/** The same name written with EE for I or OO for U (SUNITA, SUNEETA); -1 when it is not. */
function transliteratedAt(short: string, long: string): number {
  if (long.length !== short.length + 1) return -1;
  for (let i = 0; i < short.length; i++) {
    const spelled = LONG_VOWEL_SPELLINGS.get(short[i]);
    if (spelled && short.slice(0, i) + spelled + short.slice(i + 1) === long)
      return i;
  }
  return -1;
}

function isAbbreviation(short: string, long: string): boolean {
  if (!long.startsWith(short[0])) return false;
  let at = 0;
  for (const letter of long) if (letter === short[at]) at++;
  return at === short.length;
}

interface WordMatch {
  /** How alike the two words are, in tenths. */
  tenths: number;
  /** The words differ only by a vowel added at the front or the end of one. */
  edgeVowel: boolean;
}

const NO_MATCH: WordMatch = { tenths: 0, edgeVowel: false };

/** How alike two words are. */
function wordSimilarity(a: string, b: string): WordMatch {
  if (a === b) return { tenths: EXACT, edgeVowel: false };
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 1)
    return short === long[0] ? { tenths: PARTIAL, edgeVowel: false } : NO_MATCH;
  if (isSpellingVariant(short, long))
    return {
      tenths: SPELLING_VARIANT,
      edgeVowel: isEdgeVowelVariant(short, long),
    };
  // At the end of a word (RAVI, RAVEE) the change is a final vowel's, which can make another name.
  const transliterated = transliteratedAt(short, long);
  if (transliterated >= 0)
    return {
      tenths: SPELLING_VARIANT,
      edgeVowel: transliterated === short.length - 1,
    };
  if (isAbbreviation(short, long)) return { tenths: PARTIAL, edgeVowel: false };
  if (short.length >= 4 && editDistance(short, long) === 1)
    return { tenths: PARTIAL, edgeVowel: false };
  return NO_MATCH;
}

/** A pairing's total in tenths, and how many of its pairs differ only by a vowel at a word's edge. */
interface Pairing {
  tenths: number;
  edgeVowels: number;
}

/** The higher total wins; on a tie, the pairing with fewer edge-vowel pairs. */
function better(a: Pairing, b: Pairing): boolean {
  if (a.tenths !== b.tenths) return a.tenths > b.tenths;
  return a.edgeVowels < b.edgeVowels;
}

/** Above this many words on the shorter side no pairing is searched, and the names score as unpaired. */
const MAX_PAIRED_WORDS = 12;

/**
 * The best total similarity over every way of pairing each word with at most one word of the
 * other name, so neither name's word order changes it, with how many pairs that best pairing makes
 * and whether it pairs any two words that differ only by a vowel at a word's edge.
 */
function pairedSimilarity(
  left: string[],
  right: string[],
): { total: number; pairs: number; edgeVowel: boolean } {
  const [many, few] =
    left.length >= right.length ? [left, right] : [right, left];
  if (few.length > MAX_PAIRED_WORDS)
    return { total: 0, pairs: 0, edgeVowel: false };
  // best[mask]: the best pairing with exactly the words of `few` in `mask` paired so far.
  let best: (Pairing | null)[] = new Array<Pairing | null>(
    1 << few.length,
  ).fill(null);
  best[0] = { tenths: 0, edgeVowels: 0 };
  for (const word of many) {
    const matches = few.map((other) => wordSimilarity(word, other));
    const next = [...best];
    for (let mask = 0; mask < best.length; mask++) {
      const from = best[mask];
      if (!from) continue;
      matches.forEach((match, j) => {
        const paired = mask | (1 << j);
        if (paired === mask || match.tenths === 0) return;
        const candidate = {
          tenths: from.tenths + match.tenths,
          edgeVowels: from.edgeVowels + (match.edgeVowel ? 1 : 0),
        };
        const current = next[paired];
        if (!current || better(candidate, current)) next[paired] = candidate;
      });
    }
    best = next;
  }
  let chosen: Pairing = { tenths: 0, edgeVowels: 0 };
  let pairs = 0;
  best.forEach((pairing, mask) => {
    if (!pairing) return;
    const count = popcount(mask);
    const tie =
      pairing.tenths === chosen.tenths &&
      (count > pairs ||
        (count === pairs && pairing.edgeVowels < chosen.edgeVowels));
    if (pairing.tenths > chosen.tenths || tie) {
      chosen = pairing;
      pairs = count;
    }
  });
  return {
    total: chosen.tenths / EXACT,
    pairs,
    edgeVowel: chosen.edgeVowels > 0,
  };
}

/** Code-unit order: deterministic and the same in every locale, as comparing names needs. */
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** The words in a fixed order, so two names holding the same words read alike. */
function sortedWords(words: string[]): string {
  return [...words].sort(byCodeUnit).join(" ");
}

/**
 * True when the two names, each with its words in some order, spell the same letters: one name
 * ran words together or split one. Searched up to MAX_PAIRED_WORDS words a side.
 */
function spellSame(left: string[], right: string[]): boolean {
  if (left.join("").length !== right.join("").length) return false;
  // The same words in any order, at any length.
  if (sortedWords(left) === sortedWords(right)) return true;
  if (Math.max(left.length, right.length) > MAX_PAIRED_WORDS) return false;
  const full = (words: string[]) => (1 << words.length) - 1;
  const seen = new Set<string>();
  // `ahead` is what one side has spelled past the other; the side behind takes the next word.
  const search = (
    usedLeft: number,
    usedRight: number,
    ahead: string,
    leftAhead: boolean,
  ): boolean => {
    if (usedLeft === full(left) && usedRight === full(right))
      return ahead === "";
    const key = `${usedLeft}:${usedRight}:${leftAhead}:${ahead}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const takeLeft = ahead === "" || !leftAhead;
    const [words, used] = takeLeft ? [left, usedLeft] : [right, usedRight];
    return words.some((word, i) => {
      if (used & (1 << i)) return false;
      const fits =
        word.length <= ahead.length
          ? ahead.startsWith(word)
          : word.startsWith(ahead);
      if (!fits) return false;
      const rest =
        word.length <= ahead.length
          ? ahead.slice(word.length)
          : word.slice(ahead.length);
      const nowLeftAhead = word.length <= ahead.length ? leftAhead : takeLeft;
      return search(
        takeLeft ? usedLeft | (1 << i) : usedLeft,
        takeLeft ? usedRight : usedRight | (1 << i),
        rest,
        nowLeftAhead,
      );
    });
  };
  return search(0, 0, "", true);
}

function popcount(mask: number): number {
  let count = 0;
  for (let rest = mask; rest > 0; rest >>= 1) count += rest & 1;
  return count;
}

/** The score of a bank name against a PAN name; null when either has no letters. */
export function holderNameScore(
  panName: string,
  bankName: string,
): number | null {
  const pan = parseHolderName(panName);
  const bank = parseHolderName(bankName);
  if (pan.words.length === 0 || bank.words.length === 0) return null;
  let score = 100;
  let unpairedBankWords = 0;
  let edgeVowel = false;
  if (!spellSame(pan.words, bank.words)) {
    const paired = pairedSimilarity(pan.words, bank.words);
    score = Math.round(
      (200 * paired.total) / (pan.words.length + bank.words.length),
    );
    unpairedBankWords = bank.words.length - paired.pairs;
    edgeVowel = paired.edgeVowel;
  }
  // A joint account, or a business or family entity on one side only, needs a document.
  if (bank.joint || bank.business !== pan.business)
    score = Math.min(score, NAME_MATCH_REVIEW_MIN - 1);
  // A bank word the PAN name does not have leaves ownership to a person.
  // AMIT and AMITA, or NIL and ANIL, are often two people, so a vowel at a word's edge goes to a person.
  if (unpairedBankWords > 0 || edgeVowel)
    score = Math.min(score, NAME_MATCH_AUTO_VERIFY_MIN - 1);
  return score;
}

/** The name check a successful validation lands in, with its score. */
export function decideHolderNameCheck(
  panName: string | null,
  bankName: string | null,
): { nameCheck: HolderNameCheck; nameMatchScore: number | null } {
  if (!panName?.trim())
    return { nameCheck: "AWAITING_PAN_NAME", nameMatchScore: null };
  const score = bankName ? holderNameScore(panName, bankName) : null;
  if (score === null)
    return { nameCheck: "NEEDS_REVIEW", nameMatchScore: null };
  if (score >= NAME_MATCH_AUTO_VERIFY_MIN)
    return { nameCheck: "MATCHED", nameMatchScore: score };
  if (score >= NAME_MATCH_REVIEW_MIN)
    return { nameCheck: "NEEDS_REVIEW", nameMatchScore: score };
  return { nameCheck: "REFUSED", nameMatchScore: score };
}

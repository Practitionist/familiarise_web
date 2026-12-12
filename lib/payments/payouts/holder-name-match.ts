/**
 * Scores the bank's registered holder name against the name on the expert's PAN, 0 to 100,
 * deterministically and without a vendor call. RazorpayX's own `name_match_score` compares
 * against whatever name we sent it, so it never decides anything here.
 */

/** At or above this score an account is verified without anyone looking at it. */
export const NAME_MATCH_AUTO_VERIFY_MIN = 85;
/** At or above this score (and below the automatic line) an administrator decides; below it a document is needed too. */
export const NAME_MATCH_REVIEW_MIN = 60;

export type HolderNameCheck =
  "AWAITING_PAN_NAME" | "MATCHED" | "NEEDS_REVIEW" | "REFUSED";

/** Honorifics dropped only where they lead the name. */
const LEADING_HONORIFICS = new Set([
  "MR",
  "MRS",
  "MS",
  "MISS",
  "DR",
  "SHRI",
  "SRI",
  "SMT",
  "KUMARI",
]);
/** Words that make a name a joint or relationship account; these accounts always need a document. */
const JOINT_WORDS = new Set(["AND", "OR", "JOINT", "JT"]);
const RELATION_MARKER = /\b[WSDC]\s*\/\s*O\b/g;
/** Words that make a name a business's. */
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
]);
const VOWELS = new Set(["A", "E", "I", "O", "U", "Y"]);

/** A spelling that differs by one extra vowel or one doubled letter. */
const SPELLING_VARIANT = 0.9;
/** An initial, an abbreviation, or one other letter changed. */
const PARTIAL = 0.5;

interface ParsedName {
  words: string[];
  joint: boolean;
  business: boolean;
}

/** Upper-cased words with punctuation, leading honorifics and joint words dropped. */
export function parseHolderName(name: string): ParsedName {
  const upper = name.toUpperCase();
  const joint = upper.replace(RELATION_MARKER, "&").includes("&");
  const words = upper
    .replace(RELATION_MARKER, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
  while (words.length > 1 && LEADING_HONORIFICS.has(words[0])) words.shift();
  return {
    words: words.filter((word) => !JOINT_WORDS.has(word)),
    joint: joint || words.some((word) => JOINT_WORDS.has(word)),
    business: words.some((word) => BUSINESS_WORDS.has(word)),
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

function isAbbreviation(short: string, long: string): boolean {
  if (short[0] !== long[0]) return false;
  let at = 0;
  for (const letter of long) if (letter === short[at]) at++;
  return at === short.length;
}

/** How alike two words are, 0 to 1. */
export function wordSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 1) return short === long[0] ? PARTIAL : 0;
  if (isSpellingVariant(short, long)) return SPELLING_VARIANT;
  if (isAbbreviation(short, long)) return PARTIAL;
  if (short.length >= 4 && editDistance(short, long) === 1) return PARTIAL;
  return 0;
}

/** Pairs each word with at most one word of the other name, best pairs first, in any order. */
function pairedSimilarity(left: string[], right: string[]): number {
  const pairs = left.flatMap((a, i) =>
    right.map((b, j) => ({ i, j, similarity: wordSimilarity(a, b) })),
  );
  pairs.sort((x, y) => y.similarity - x.similarity || x.i - y.i || x.j - y.j);
  const usedLeft = new Set<number>();
  const usedRight = new Set<number>();
  let total = 0;
  for (const { i, j, similarity } of pairs) {
    if (similarity === 0 || usedLeft.has(i) || usedRight.has(j)) continue;
    usedLeft.add(i);
    usedRight.add(j);
    total += similarity;
  }
  return total;
}

/** The score of a bank name against a PAN name; null when either has no letters. */
export function holderNameScore(
  panName: string,
  bankName: string,
): number | null {
  const pan = parseHolderName(panName);
  const bank = parseHolderName(bankName);
  if (pan.words.length === 0 || bank.words.length === 0) return null;
  let score =
    pan.words.join("") === bank.words.join("")
      ? 100
      : Math.round(
          (200 * pairedSimilarity(pan.words, bank.words)) /
            (pan.words.length + bank.words.length),
        );
  // A shared or someone else's account needs a document; a business's never passes on its own.
  if (bank.joint && !pan.joint)
    score = Math.min(score, NAME_MATCH_REVIEW_MIN - 1);
  if (bank.business && !pan.business)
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

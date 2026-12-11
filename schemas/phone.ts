import * as z from "zod";

const SEPARATORS_RE = /[\s().\u2010-\u2015-]/g;
const REPEATED_DIGITS_RE = /(\d)\1{9,}/;
const E164_RE = /^\+[1-9]\d{7,14}$/;

const INDIAN_MOBILE_RE = /^(?:91|[0T])?([6-9]\d{9})$/;
const INDIAN_LANDLINE_RE = /^[0T]([1-5]\d{9})$/;
const INDIAN_NATIONAL_RE = /^[1-9]\d{9}$/;

const CALLING_CODE_RE =
  /^(?:1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|\d{3})/;
/** Italy, Ivory Coast, Benin, Gabon, Congo and San Marino dial a leading zero from abroad. */
const LEADING_ZERO_CODES = new Set(["39", "225", "229", "241", "242", "378"]);

/** Bracketed `(0)`, the trunk prefix a caller from abroad leaves out, is kept as `T`. */
function compactPhone(raw: string): string {
  return raw.replace(/\(\s*0\s*\)/, "T").replace(SEPARATORS_RE, "");
}

function internationalE164(digits: string): string | null {
  const code = CALLING_CODE_RE.exec(digits)?.[0];
  if (!code) return null;
  const rest = digits.slice(code.length);

  if (code === "91") {
    const national = rest.replace(/^[0T]/, "");
    return INDIAN_NATIONAL_RE.test(national) ? `+91${national}` : null;
  }

  const bracketedZero = rest.startsWith("T");
  const national = bracketedZero ? rest.slice(1) : rest;
  const unclearZero = LEADING_ZERO_CODES.has(code)
    ? bracketedZero
    : national.startsWith("0");
  const e164 = `+${code}${national}`;
  return !unclearZero && E164_RE.test(e164) ? e164 : null;
}

/** A number with no country code is Indian; a spelling that could mean two numbers is null. */
function toE164(raw: string): string | null {
  const phone = compactPhone(raw);
  if (REPEATED_DIGITS_RE.test(phone)) return null;
  if (phone.startsWith("+")) return internationalE164(phone.slice(1));
  if (phone.startsWith("00")) {
    // `00` and ten digits is a mistyped Indian mobile or a short foreign number.
    return INDIAN_MOBILE_RE.test(phone.slice(2)) && phone.length === 12
      ? null
      : internationalE164(phone.slice(2));
  }
  const national =
    INDIAN_MOBILE_RE.exec(phone) ?? INDIAN_LANDLINE_RE.exec(phone);
  return national ? `+91${national[1]}` : null;
}

/** A phone number stored as E.164 (at most 16 characters): an Indian number in any common spelling, or an international one with its `+` or `00`. */
export const e164PhoneSchema = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const phone = toE164(value);
    if (phone) return phone;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "Enter an Indian phone number, or start with + and the country code",
    });
    return z.NEVER;
  });

/** An optional phone field: blank or null is absent, anything else must be a phone. */
export const optionalE164PhoneSchema = z
  .string()
  .nullish()
  .transform((value, ctx) => {
    if (!value?.trim()) return undefined;
    const parsed = e164PhoneSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue.message });
    }
    return z.NEVER;
  });

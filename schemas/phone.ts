import { z } from "zod";

const INDIAN_MOBILE_RE = /^(?:\+91|91|0)?([6-9]\d{9})$/;
const E164_RE = /^\+[1-9]\d{7,14}$/;
const REPEATED_DIGITS_RE = /(\d)\1{9,}/;

/** A phone number stored as E.164 (at most 16 characters): an Indian mobile in any common spelling, or an international number with its `+`. */
export const e164PhoneSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s()-]/g, ""))
  .refine((value) => !REPEATED_DIGITS_RE.test(value), {
    message: "Invalid phone number",
  })
  .transform((value, ctx) => {
    const indianMatch = INDIAN_MOBILE_RE.exec(value);
    if (indianMatch) {
      return `+91${indianMatch[1]}`;
    }
    if (E164_RE.test(value)) {
      return value;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "Enter a valid Indian mobile or international E.164 phone number",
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

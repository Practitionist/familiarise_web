import { z } from "zod";

import { TRACE_KINDS } from "@/lib/backoffice/entity-trace-types";
import { callbackPhoneSchema } from "@/lib/validation/phone";
import { searchUserId } from "@/schemas/common/id";

/**
 * What the console's record lookup accepts and answers with. Free of database
 * imports, so Find reads a query the same way the server does.
 */

export const LOOKUP_RESULT_KINDS = [
  "person",
  "payment",
  "refund",
  "dispute",
  "booking",
  "case",
  "organization",
] as const;
export type LookupResultKind = (typeof LOOKUP_RESULT_KINDS)[number];

export const lookupResponseSchema = z.object({
  results: z.array(
    z.object({
      kind: z.enum(LOOKUP_RESULT_KINDS),
      id: z.string(),
      title: z.string(),
      /** One line that tells two results of a kind apart: amount, status, email. */
      detail: z.string(),
      href: z.string(),
      /** What Trace opens for this record, for a viewer who may open Trace. */
      trace: z.object({ kind: z.enum(TRACE_KINDS), id: z.string() }).optional(),
    }),
  ),
});
export type LookupResult = z.infer<
  typeof lookupResponseSchema
>["results"][number];

export const LOOKUP_MAX_RESULTS = 8;
/** Free text shorter than this would match half the directory. */
export const LOOKUP_MIN_TEXT = 3;

export type LookupQueryKind =
  | "email"
  | "phone"
  | "payment"
  | "order"
  | "refund"
  | "dispute"
  | "case"
  | "id"
  | "text";

const CASE_REFERENCE = /^FAM-\d{4}-\d{6,}$/i;

/** How a query is read; null when it is too short to look up. */
export function detectLookupKind(raw: string): LookupQueryKind | null {
  const q = raw.trim();
  if (!q) return null;
  // Before the id prefixes: "pay_asha@example.com" is an email, not a payment id.
  if (q.includes("@")) return "email";
  if (q.startsWith("pay_")) return "payment";
  if (q.startsWith("order_")) return "order";
  if (q.startsWith("rfnd_")) return "refund";
  if (q.startsWith("disp_")) return "dispute";
  if (CASE_REFERENCE.test(q)) return "case";
  if (searchUserId(q)) return "id";
  if (callbackPhoneSchema.safeParse(q).success) return "phone";
  return q.length >= LOOKUP_MIN_TEXT ? "text" : null;
}

const INDIAN_E164 = /^\+91(\d{10})$/;

/**
 * The ways a typed phone number may be stored. `User.phone` keeps what its
 * owner typed, so an Indian mobile is tried as E.164, as its ten digits and
 * with the 0 and 91 prefixes; a stored number with spaces is not matched.
 */
export function storedPhoneForms(raw: string): string[] {
  const parsed = callbackPhoneSchema.safeParse(raw);
  if (!parsed.success) return [];
  const forms = new Set([parsed.data, raw.trim().replace(/[\s()-]/g, "")]);
  const national = INDIAN_E164.exec(parsed.data)?.[1];
  if (national) {
    forms.add(national);
    forms.add(`0${national}`);
    forms.add(`91${national}`);
  }
  return [...forms];
}

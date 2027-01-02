import { z } from "zod";

import { TRACE_KINDS } from "@/lib/backoffice/entity-trace-types";
import { searchId } from "@/schemas/common/id";
import { e164PhoneSchema } from "@/schemas/phone";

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
const GATEWAY_ID_PREFIX = /^(?:pay|order|rfnd|disp|pout)_/i;

/**
 * The query as it is looked up: trimmed, with a gateway id's prefix in the lower
 * case it is stored in. The rest of a gateway id is case-sensitive and stays as typed.
 */
export function normaliseLookupQuery(raw: string): string {
  const q = raw.trim();
  // "PAY_asha@example.com" is an email, not a payment id.
  if (q.includes("@")) return q;
  return q.replace(GATEWAY_ID_PREFIX, (prefix) => prefix.toLowerCase());
}

/** How a query is read; null when it is too short to look up. */
export function detectLookupKind(raw: string): LookupQueryKind | null {
  const q = normaliseLookupQuery(raw);
  if (!q) return null;
  // Before the id prefixes: "pay_asha@example.com" is an email, not a payment id.
  if (q.includes("@")) return "email";
  if (q.startsWith("pay_")) return "payment";
  if (q.startsWith("order_")) return "order";
  if (q.startsWith("rfnd_")) return "refund";
  if (q.startsWith("disp_")) return "dispute";
  if (CASE_REFERENCE.test(q)) return "case";
  if (searchId(q)) return "id";
  if (searchPhone(q)) return "phone";
  return q.length >= LOOKUP_MIN_TEXT ? "text" : null;
}

/** The phone number a search term names, in its stored form (E.164), or null. */
export function searchPhone(term: string): string | null {
  const parsed = e164PhoneSchema.safeParse(term);
  return parsed.success ? parsed.data : null;
}

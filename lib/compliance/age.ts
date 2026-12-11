import * as z from "zod";

import { istCalendarDay } from "@/lib/compliance/ist-period";

/**
 * Age gate: Familiarise is for adults. Anyone under 18 (the DPDP s.2(f) "child")
 * is refused at every path that stores a date of birth or completes onboarding,
 * so no child's data is processed and no verifiable-parental-consent flow
 * (s.9, Rule 10) is needed.
 *
 * Collecting the date of birth to run this check is itself exempt: Fourth
 * Schedule Part B item 6 covers "confirmation by the Data Fiduciary that the
 * Data Principal is not a child".
 */

/** DPDP s.2(f) — a "child" is an individual who has not completed 18 years. */
export const AGE_OF_MAJORITY = 18;

/**
 * Whole years elapsed between `dob` and `asOf`, calendar-correct (an 18th
 * birthday today counts as 18). Returns null for an absent or invalid date.
 *
 * Takes a `Date`, not a string: parsing is Zod's job at the schema boundary
 * (see DateOfBirthSchema), and this helper only does the arithmetic Zod cannot
 * express. `null`/`undefined` are still accepted because `User.dateOfBirth` is
 * nullable in Prisma, so a caller reading a stored profile legitimately has one.
 */
export function ageInYears(
  dob: Date | null | undefined,
  asOf: Date = new Date(),
): number | null {
  if (!dob) return null;
  const d = dob;
  if (Number.isNaN(d.getTime())) return null;

  // Birthdays count in India: compare the stored day with today's IST date.
  const today = istCalendarDay(asOf);
  let age = today.getUTCFullYear() - d.getUTCFullYear();
  const monthDelta = today.getUTCMonth() - d.getUTCMonth();
  if (
    monthDelta < 0 ||
    (monthDelta === 0 && today.getUTCDate() < d.getUTCDate())
  ) {
    age -= 1;
  }
  return age;
}

/**
 * True only when the date of birth is present, sane, and puts the person at or
 * past the age of majority. Fails closed: a missing or future date is NOT an
 * adult, because an unknown age must never be treated as consentable.
 */
export function isAdult(
  dob: Date | null | undefined,
  asOf: Date = new Date(),
): boolean {
  const age = ageInYears(dob, asOf);
  if (age === null) return false;
  // A negative age means the date is in the future — junk input, not an adult.
  if (age < 0) return false;
  // Beyond any plausible human lifespan; treat as a typo rather than accepting.
  if (age > 120) return false;
  return age >= AGE_OF_MAJORITY;
}

/** Copy shown when the gate rejects. Kept here so UI and API cannot drift. */
export const UNDER_AGE_MESSAGE = `You must be at least ${AGE_OF_MAJORITY} to use Familiarise.`;

/** Neutral helper under the date field: the cutoff is not named before entry. */
export const DATE_OF_BIRTH_HELPER =
  "We use this once, to check you are eligible to use Familiarise.";

/**
 * The 18+ date-of-birth rule, defined once and reused by every onboarding
 * schema so the wizard's step schemas, the gate and the canonical user schema
 * cannot drift apart.
 */
const INVALID_DOB = "Enter a valid date of birth";

export const DateOfBirthSchema = z
  .union(
    [
      z.date({ error: INVALID_DOB }),
      // A string branch rather than `z.coerce.date()`. Coercing first
      // destroys the evidence: `new Date("2001-02-29")` does not throw, it
      // rolls forward to 2001-03-01, so the schema would end up validating a
      // birthday the user never typed.
      //
      // Zod's own string formats do the calendar check — both are leap-year
      // and month-length aware, so no hand-rolled date parsing is needed.
      // `.date()` matches the YYYY-MM-DD the date input emits; `.datetime()`
      // matches the full ISO string a Date becomes after the wizard's JSON
      // round-trip between steps.
      z
        .union([z.string().date(), z.string().datetime()], {
          error: INVALID_DOB,
        })
        .transform((s) => new Date(s)),
    ],
    {
      error: (issue) =>
        issue.input === undefined ? "Date of birth is required" : undefined,
    },
  )
  .refine((d) => isAdult(d), { message: UNDER_AGE_MESSAGE });

import type { NextRequest } from "next/server";
import { z } from "zod";

/** Thrown for a `?date=` that is not a `YYYY-MM-DD` day the job can run for; the route answers 400. */
export class InvalidDateParamError extends Error {
  constructor() {
    super("INVALID_DATE");
    this.name = "InvalidDateParamError";
  }
}

const dateParamSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The `?date=YYYY-MM-DD` a manual caller sends to run one day again; absent on the ticker. */
export function parseDateParam(req: NextRequest): string | undefined {
  const raw = req.nextUrl.searchParams.get("date");
  if (raw === null) return undefined;
  const parsed = dateParamSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidDateParamError();
  return parsed.data;
}

/** Thrown for a `?skip=` or `?after=` that names no place to go on from; the route answers 400. */
export class InvalidResumeParamError extends Error {
  constructor() {
    super("INVALID_RESUME");
    this.name = "InvalidResumeParamError";
  }
}

const resumeParamSchema = z.union([
  z
    .object({
      skip: z
        .string()
        .regex(/^\d{1,9}$/)
        .transform(Number),
    })
    .strict(),
  // A settlement id, or "" for the first settlement of the date.
  z.object({ after: z.string().regex(/^[A-Za-z0-9_]{0,64}$/) }).strict(),
]);

/** Where a manual run of one date goes on, as the previous run's `resume` gave it; absent when neither is sent. */
export function parseResumeParam(
  req: NextRequest,
): { skip: number } | { after: string } | undefined {
  const params = req.nextUrl.searchParams;
  const sent = Object.fromEntries(
    ["skip", "after"].flatMap((key) => {
      const value = params.get(key);
      return value === null ? [] : [[key, value]];
    }),
  );
  if (Object.keys(sent).length === 0) return undefined;
  const parsed = resumeParamSchema.safeParse(sent);
  if (!parsed.success) throw new InvalidResumeParamError();
  return parsed.data;
}

/**
 * The plan limits an admin enters on System health; no server import, so the
 * form and the route parse the same body.
 */
import { z } from "zod";

/** Resend's smallest plan sends 3,000 a month and 100 a day; the bounds only catch typing slips. */
export const PLAN_LIMIT_BOUNDS = {
  monthly: { min: 100, max: 10_000_000 },
  daily: { min: 10, max: 1_000_000 },
} as const;

const limit = (bounds: { min: number; max: number }) =>
  z
    .number()
    .int()
    .min(bounds.min, `At least ${bounds.min}`)
    .max(bounds.max, `At most ${bounds.max}`)
    .optional();

/**
 * A window left out has no limit set here; a field sent is a whole number, so
 * text that JSON turned into null is refused, never read as a clear.
 */
export const planLimitShape = {
  monthlyLimit: limit(PLAN_LIMIT_BOUNDS.monthly),
  dailyLimit: limit(PLAN_LIMIT_BOUNDS.daily),
};

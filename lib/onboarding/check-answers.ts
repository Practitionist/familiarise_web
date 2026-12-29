import {
  AvailabilityContractError,
  validateCustomWindows,
  validateWeeklyWindows,
  weeklyZoneRefusal,
} from "@/lib/scheduling/availability-contract";
import {
  resolveWeeklyTimezone,
  weeklyLocalColumnsForSave,
} from "@/lib/scheduling/weeklyUtcOffset";
import { ScheduleType } from "@prisma/client";
import { z } from "zod";
import { idSchema } from "@/schemas/common/id";
import {
  ExpertProfileFormSchema,
  type OnboardingFormDataSchema,
} from "@/utils/onboarding";

export type AnswerProblem = { field: string; message: string };

const Chosen = z.object({ id: idSchema });
const Moment = z.string().refine((value) => !Number.isNaN(Date.parse(value)));

const EXPERT_CHECKS: [string, z.ZodType, string][] = [
  ["domain", Chosen, "Choose your field of expertise."],
  ["subDomains", z.array(Chosen).nullish(), "Choose your specialties again."],
  ["tags", z.array(Chosen).nullish(), "Choose your skills again."],
  [
    "customSlots",
    z.array(z.object({ startsAt: Moment, endsAt: Moment })).nullish(),
    "Choose a start and an end for every date.",
  ],
];

/**
 * What the wizard's form schema lets through and a submit must not: what the web
 * page fills in itself, what `onboardingSubmitBody` cannot read, and what a web
 * step requires before it lets the person go on.
 */
export function unusableAnswers(
  answers: Record<string, unknown>,
  path: "LEARNER" | "EXPERT",
): AnswerProblem[] {
  const problems: AnswerProblem[] = [];
  // The web falls back to the browser's zone; a server has none to offer.
  if (typeof answers.timezone !== "string" || !answers.timezone.trim()) {
    problems.push({ field: "timezone", message: "Choose your time zone." });
  }
  if (path === "LEARNER") return problems;
  for (const [field, schema, message] of EXPERT_CHECKS) {
    if (!schema.safeParse(answers[field]).success) {
      problems.push({ field, message });
    }
  }
  // The step's own schema, because the form's keeps its fields optional while it is filled in.
  // The web step starts on weekly hours, so that one answer may be left out.
  const step = ExpertProfileFormSchema.safeParse({
    ...answers,
    scheduleType: answers.scheduleType ?? ScheduleType.WEEKLY,
  });
  for (const { path: at, message } of step.error?.issues ?? []) {
    const field = String(at[0]);
    if (problems.every((problem) => problem.field !== field)) {
      problems.push({ field, message });
    }
  }
  return problems;
}

/** The refusal the submit's availability contract would give these hours, or null. */
export function hoursProblem(
  answers: z.output<typeof OnboardingFormDataSchema>,
): AnswerProblem | null {
  if (answers.path !== "EXPERT") return null;
  if (answers.scheduleType === "CUSTOM") {
    const refusal = validateCustomWindows(answers.customSlots ?? []);
    return refusal
      ? {
          field: "customSlots",
          message: new AvailabilityContractError(refusal).message,
        }
      : null;
  }
  const zone = resolveWeeklyTimezone(answers.timezone);
  const refusal =
    weeklyZoneRefusal(zone) ??
    validateWeeklyWindows(
      (answers.weeklySlots ?? []).map((slot) => ({
        ...slot,
        ...weeklyLocalColumnsForSave(slot, zone),
      })),
    );
  return refusal
    ? {
        field: "weeklySlots",
        message: new AvailabilityContractError(refusal).message,
      }
    : null;
}

import type { PlanEmailSupport, PlanLevel } from "@prisma/client";
import {
  PLAN_EMAIL_SUPPORT_TEXT,
  planLevelLabel,
} from "@/lib/labels/plan-labels";
import {
  planDurationText,
  type PlanLengthCopyInput,
} from "@/lib/offerings/plan-length-copy";

/** The labels a 1:1 plan's facts row uses, on the expert profile and the plan page alike. */
export type PlanFactLabel =
  | "Duration"
  | "Format"
  | "Length"
  | "Sessions"
  | "Cadence"
  | "Support"
  | "Level"
  | "Language";

export interface PlanFact {
  label: PlanFactLabel;
  value: string;
}

interface SharedFactsInput {
  level?: PlanLevel | null;
  language?: string | null;
}

export interface ConsultationFactsInput extends SharedFactsInput {
  durationInHours: number;
}

export interface MentorshipFactsInput
  extends SharedFactsInput, PlanLengthCopyInput {
  totalSessions: number;
  sessionsPerWeek: number;
  sessionDurationInHours: number;
  emailSupport?: PlanEmailSupport | null;
}

/** A consultation is always a one-to-one video call. */
const CONSULTATION_FORMAT = "1:1 video call";

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** "30 min", "1 h", "1.5 h": the compact length of a call. */
export function hoursShort(hours: number): string {
  if (hours > 0 && hours < 1) return `${Math.round(hours * 60)} min`;
  return `${hours} h`;
}

/** "30 minutes", "1 hour", "2 hours". */
export function hoursLong(hours: number): string {
  if (hours > 0 && hours < 1) return plural(Math.round(hours * 60), "minute");
  return plural(hours, "hour");
}

function sharedFacts(plan: SharedFactsInput): PlanFact[] {
  const facts: PlanFact[] = [
    { label: "Level", value: planLevelLabel(plan.level) },
  ];
  const language = plan.language?.trim();
  if (language) facts.push({ label: "Language", value: language });
  return facts;
}

/** Duration · Format · Level · Language. */
export function consultationFacts(plan: ConsultationFactsInput): PlanFact[] {
  return [
    { label: "Duration", value: hoursLong(plan.durationInHours) },
    { label: "Format", value: CONSULTATION_FORMAT },
    ...sharedFacts(plan),
  ];
}

/** Length · Sessions · Cadence · Support · Level · Language. */
export function mentorshipFacts(plan: MentorshipFactsInput): PlanFact[] {
  const totalHours = plan.totalSessions * plan.sessionDurationInHours;
  return [
    { label: "Length", value: planDurationText(plan) },
    {
      label: "Sessions",
      value: `${plan.totalSessions} · ${hoursShort(totalHours)} total`,
    },
    {
      label: "Cadence",
      value: `${plural(plan.sessionsPerWeek, "session")} a week · ${hoursShort(plan.sessionDurationInHours)} each`,
    },
    ...(plan.emailSupport
      ? [
          {
            label: "Support" as const,
            value: PLAN_EMAIL_SUPPORT_TEXT[plan.emailSupport],
          },
        ]
      : []),
    ...sharedFacts(plan),
  ];
}

/** The booking panel's one line under the price: "1 h · 1:1 video call". */
export function consultationKeyFacts(
  plan: Pick<ConsultationFactsInput, "durationInHours">,
): string {
  return `${hoursShort(plan.durationInHours)} · ${CONSULTATION_FORMAT}`;
}

/** The booking panel's one line under the price: "4 sessions · 1 a week · 1 h each". */
export function mentorshipKeyFacts(
  plan: Pick<
    MentorshipFactsInput,
    "totalSessions" | "sessionsPerWeek" | "sessionDurationInHours"
  >,
): string {
  return `${plural(plan.totalSessions, "session")} · ${plan.sessionsPerWeek} a week · ${hoursShort(plan.sessionDurationInHours)} each`;
}

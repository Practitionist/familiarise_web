/** A program's rules as sentences, the same on the list, its page and the forms. */
import type { FundingSource, OverageBehavior } from "@prisma/client";

import { rupees } from "@/lib/dashboard/org-commerce/days";
import { getPermutationGuidance } from "@/lib/enterprise/reachable-paths";
import type { Tone } from "@/lib/ui/tone";
import {
  isDeletable,
  type Assignment,
  type ListedProgram,
  type ProgramDetail,
} from "./program-api";
import {
  formOf,
  isUnlimited,
  overOf,
  type Cycle,
  type PlanType,
  type RuleForm,
} from "./program-form";

export const STATE: Record<ListedProgram["status"], [string, Tone]> = {
  ACTIVE: ["In use", "success"],
  PAUSED: ["Paused", "warning"],
  EXPIRED: ["Ended", "neutral"],
  CANCELLED: ["Ended", "neutral"],
};

export const CYCLE_EVERY: Record<Cycle, string> = {
  MONTHLY: "a month",
  QUARTERLY: "every three months",
  ANNUAL: "a year",
};

export const PLAN_WORDS: Record<PlanType, string> = {
  CONSULTATION: "one-to-one calls",
  MENTORSHIP: "mentorships",
  WEBINAR: "webinars",
  CLASS: "classes",
};

export const listOf = (words: string[]) =>
  words.length > 1
    ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`
    : (words[0] ?? "");

export const sentenceCase = (s: string) =>
  s.charAt(0).toUpperCase() + s.slice(1);

export const peopleCount = (n: number) =>
  n === 1 ? "1 person" : `${n} people`;

export const coversWords = (types: PlanType[]) =>
  types.length
    ? listOf(types.map((t) => PLAN_WORDS[t]))
    : "every kind of session";

export const endPlaceLabel = (a: Assignment) =>
  isDeletable(a) ? "Delete this place" : "Cancel this place";

/** What ending someone's place does, and what of it is billed. */
export function endPlaceWords(
  a: Assignment,
  { name, billedPerPerson }: Pick<ProgramDetail, "name" | "billedPerPerson">,
): string {
  if (isDeletable(a)) {
    return `It hasn’t started yet. They can’t book on ${name} unless you add them again.${billedPerPerson ? " Nothing is billed for it." : ""}`;
  }
  return `They can’t book on ${name} any more. Sessions already booked and what they have used stay as they are.${billedPerPerson ? " The days they’ve had it since your last licence invoice, up to yesterday, go on your next one." : ""}`;
}

/** What each person gets: "2 sessions a month". */
export function givesShort(f: RuleForm): string {
  const every = CYCLE_EVERY[f.cycle];
  if (f.type === "CREDIT_POOL") {
    return `${rupees(Math.round(Number(f.amount) * 100) || 0)} ${every}`;
  }
  if (isUnlimited(f)) return "No limit on sessions";
  return `${f.sessions} ${f.sessions === "1" ? "session" : "sessions"} ${every}`;
}

export const gives = (f: RuleForm) =>
  isUnlimited(f) ? givesShort(f) : `${givesShort(f)} for each person`;

export const AFTER: Record<OverageBehavior, string> = {
  BLOCK: "Booking stops when it runs out",
  CHARGE_ORG: "The organisation pays for extra sessions",
  CHARGE_MEMBER: "Members pay for extra sessions",
};

/** The list's line under a program's name. */
export function summaryLine(p: ListedProgram): string {
  const f = formOf(p);
  if (isUnlimited(f)) return `${gives(f)}.`;
  return `${gives(f)}. ${AFTER[overOf(f, null)]}.`;
}

/** Use within the allowance out of the whole of it, extras named after. */
export function usedOutOf(
  unit: "SESSIONS" | "RUPEES",
  included: number,
  total: number | null,
  extra: number,
): string {
  const n = (v: number) => (unit === "RUPEES" ? rupees(v) : String(v));
  const noun = unit === "SESSIONS" ? " sessions" : "";
  if (total === null) return `${n(included)}${noun}`;
  const past = extra > 0 ? `, and ${n(extra)} extra` : "";
  return `${n(included)} of ${n(total)}${noun}${past}`;
}

/** What the live places have used of what they give together. */
export function usageOf(p: ListedProgram) {
  const u = p.utilization;
  if (!u || u.activeAssignments === 0) return null;
  const pool = p.creditPoolConfig;
  const each = pool
    ? pool.creditBudgetPaise
    : (p.licensedSeatConfig?.coveredEngagementsPerCycle ?? null);
  const total = each === null ? null : each * u.activeAssignments;
  const used = (pool ? u.consumedPaise : u.engagementsUsed) - u.extra;
  return {
    used,
    total,
    label: usedOutOf(pool ? "RUPEES" : "SESSIONS", used, total, u.extra),
  };
}

/** The rules as label and value rows, for the program's page and the comparison. */
export function ruleRows(f: RuleForm) {
  const over = overOf(f, null);
  const every = CYCLE_EVERY[f.cycle];
  const rows: { label: string; value: string; hint?: string }[] = [
    {
      label: "Each person gets",
      value: givesShort(f),
      hint: isUnlimited(f)
        ? undefined
        : "It starts again when their period ends. What is left unused doesn’t carry over.",
    },
    {
      label: "What it covers",
      value: sentenceCase(listOf(f.covers.map((t) => PLAN_WORDS[t]))),
    },
  ];
  if (!isUnlimited(f)) {
    rows.push({
      label: "When it runs out",
      value:
        over === "BLOCK"
          ? AFTER.BLOCK
          : `${AFTER[over]}, up to ${rupees(Number(f.max) * 100)} ${every}`,
      hint:
        over !== "BLOCK" && Number(f.surcharge) > 0
          ? `${f.surcharge}% is added to each extra session.`
          : undefined,
    });
    if (f.cap) {
      rows.push({
        label: "Most one session can cost",
        value: rupees(Number(f.cap) * 100),
      });
    }
  }
  if (f.type === "LICENSED_SEAT") {
    rows.push({
      label: "Price for each person",
      value: `${rupees(Number(f.price) * 100)} ${every}`,
      hint: "Kept with the program. Bookings and licence fees are billed as your contract says.",
    });
  }
  return rows;
}

/** One plain line beside the choice about extra sessions, for an unusual pairing. */
export function fundingNote(
  f: RuleForm,
  funding: FundingSource | null,
): string | null {
  if (!funding) return null;
  const { code } = getPermutationGuidance({
    fundingSource: funding,
    programType: f.type,
    overageBehavior: overOf(f, funding),
    overageSurchargeBps: Math.round(Number(f.surcharge) * 100) || null,
  });
  return NOTES[code] ?? null;
}

const NOTES: Record<string, string> = {
  WALLET_CHARGE_ORG_SURCHARGE:
    "The extra charge and 18% GST come out of your wallet when the session is booked.",
  LICENSE_CHARGE_ORG: "Extra sessions are invoiced on top of your licence fee.",
  PERSONAL_CHARGE_ORG:
    "Members pay the normal price themselves, and you’re invoiced for the extra sessions.",
  LICENSE_CREDIT_POOL:
    "Your licence fee already covers sessions, so an amount of money only limits each person.",
  SPLIT_TENDER_CHARGE_MEMBER:
    "The expert is paid only after the member’s own payment goes through.",
  CHARGE_ORG_WITH_SURCHARGE:
    "You pay the session price, the extra charge and 18% GST.",
  WALLET_LICENSED_SEAT:
    "Each session takes its price from your wallet. The most one session can cost limits that.",
  INVOICE_CREDIT_POOL: "Sessions are added to your invoice as they’re booked.",
  PERSONAL_PROGRAM_ALLOWANCE:
    "Members pay when they book. The program only limits what they can book.",
};

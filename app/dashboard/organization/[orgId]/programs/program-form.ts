/**
 * The new-program and change-rules form: what it holds, and the request bodies
 * it becomes. Amounts are typed in rupees and sent in paise.
 */
import type {
  FundingSource,
  OverageBehavior,
  ProgramType,
} from "@prisma/client";

import { validateProgramCommercialFields } from "@/lib/enterprise/program-commercial-fields";
import { defaultOverageBehaviorForFunding } from "@/lib/enterprise/reachable-paths";
import type { ProgramRecord } from "./program-api";

export type PlanType = ProgramRecord["coveredPlanTypes"][number];
export type Cycle = "MONTHLY" | "QUARTERLY" | "ANNUAL";

export interface RuleForm {
  type: ProgramType;
  sessions: string;
  price: string;
  amount: string;
  cycle: Cycle;
  covers: PlanType[];
  /** Null until chosen, so the way of paying picks the default. */
  over: OverageBehavior | null;
  max: string;
  surcharge: string;
  cap: string;
}

export const ALL_PLAN_TYPES: PlanType[] = [
  "CONSULTATION",
  "MENTORSHIP",
  "WEBINAR",
  "CLASS",
];

const typed = (paise: number | null | undefined) =>
  paise === null || paise === undefined ? "" : String(paise / 100);

export function emptyForm(): RuleForm {
  return {
    type: "LICENSED_SEAT",
    sessions: "2",
    price: "5000",
    amount: "3000",
    cycle: "MONTHLY",
    covers: ["CONSULTATION"],
    over: null,
    max: "",
    surcharge: "",
    cap: "",
  };
}

export function formOf(p: ProgramRecord): RuleForm {
  const seat = p.licensedSeatConfig;
  const pool = p.creditPoolConfig;
  const config = seat ?? pool;
  const blank = emptyForm();
  return {
    type: p.type,
    sessions: seat?.coveredEngagementsPerCycle?.toString() ?? "",
    price: seat ? typed(seat.ratePerSeatPaise) : blank.price,
    amount: pool ? typed(pool.creditBudgetPaise) : blank.amount,
    cycle: config?.cycle ?? "MONTHLY",
    // A program with no list covers every kind of session.
    covers: p.coveredPlanTypes.length ? p.coveredPlanTypes : ALL_PLAN_TYPES,
    over: config?.overageBehavior ?? "BLOCK",
    max: typed(config?.maxOveragePerCyclePaise),
    surcharge:
      config?.overageSurchargeBps === null ||
      config?.overageSurchargeBps === undefined
        ? ""
        : String(config.overageSurchargeBps / 100),
    cap: typed(config?.priceCapPerEngagementPaise),
  };
}

export const isUnlimited = (f: RuleForm) =>
  f.type === "LICENSED_SEAT" && f.sessions.trim() === "";

export function overOf(
  f: RuleForm,
  funding: FundingSource | null,
): OverageBehavior {
  if (isUnlimited(f)) return "BLOCK";
  return f.over ?? defaultOverageBehaviorForFunding(funding);
}

/** The values both routes take, or why the form cannot be saved yet. */
export function readRules(f: RuleForm, funding: FundingSource | null) {
  if (f.covers.length === 0) {
    return {
      ok: false as const,
      error: "Choose at least one kind of session it covers.",
    };
  }
  const over = overOf(f, funding);
  const checked = validateProgramCommercialFields({
    programType: f.type === "CREDIT_POOL" ? "CREDIT_POOL" : "LICENSED_SEAT",
    overageBehavior: over,
    // With no limit on sessions there is nothing to cap, and the server says so.
    priceCapPerEngagementRupees: isUnlimited(f) ? "" : f.cap,
    maxOveragePerCycleRupees: f.max,
    overageSurchargePct: f.surcharge,
    ratePerSeatRupees: f.price,
    coveredEngagementsPerCycle: f.sessions,
    creditsPerCycle: f.amount,
  });
  if (!checked.ok) return { ok: false as const, error: checked.error };
  return { ok: true as const, over, value: checked.value };
}

type Read = Extract<ReturnType<typeof readRules>, { ok: true }>;

function limitsOf({ over, value }: Read) {
  return {
    overageBehavior: over,
    overageSurchargeBps: value.overageSurchargeBps,
    priceCapPerEngagementPaise: value.priceCapPerEngagementPaise,
    maxOveragePerCyclePaise: value.maxOveragePerCyclePaise,
  };
}

export function createBody(
  f: RuleForm,
  read: Read,
  head: { name: string; contractId: string; forceOverlap: boolean },
) {
  const shared = { ...head, coveredPlanTypes: f.covers };
  const config = { cycle: f.cycle, ...limitsOf(read) };
  return f.type === "CREDIT_POOL"
    ? {
        ...shared,
        type: f.type,
        creditPoolConfig: {
          ...config,
          creditBudgetPaise: read.value.creditBudgetPaise,
        },
      }
    : {
        ...shared,
        type: f.type,
        licensedSeatConfig: {
          ...config,
          ratePerSeatPaise: read.value.ratePerSeatPaise,
          coveredEngagementsPerCycle: read.value.coveredEngagementsPerCycle,
        },
      };
}

const amounts = (f: RuleForm, read: Read) =>
  f.type === "CREDIT_POOL"
    ? { creditBudgetPaise: read.value.creditBudgetPaise }
    : {
        ratePerSeatPaise: read.value.ratePerSeatPaise,
        coveredEngagementsPerCycle: read.value.coveredEngagementsPerCycle,
      };

/** An edit in place, for a program nobody has been added to. */
export function editBody(
  f: RuleForm,
  read: Read,
  saved: ProgramRecord,
  name: string,
) {
  const was = saved.licensedSeatConfig ?? saved.creditPoolConfig;
  const { overageBehavior, overageSurchargeBps, ...rest } = limitsOf(read);
  return {
    name,
    coveredPlanTypes: f.covers,
    ...rest,
    ...amounts(f, read),
    ...(overageBehavior !== was?.overageBehavior && { overageBehavior }),
    ...(overageSurchargeBps !== was?.overageSurchargeBps && {
      overageSurchargeBps,
    }),
  };
}

/** New rules for a program in use: the server ends it and starts another. */
export function replaceBody(
  f: RuleForm,
  read: Read,
  name: string,
  migrateAssignments: boolean,
) {
  return {
    name,
    cycle: f.cycle,
    coveredPlanTypes: f.covers,
    ...limitsOf(read),
    ...amounts(f, read),
    migrateAssignments,
  };
}

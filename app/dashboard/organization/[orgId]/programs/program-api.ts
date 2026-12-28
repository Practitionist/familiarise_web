/** What the Programs pages read, parsed, and the addresses they write to. */
import { z } from "zod";

import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";

const cycle = z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]);
const overage = z.enum(["BLOCK", "CHARGE_MEMBER", "CHARGE_ORG"]);
export const planType = z.enum([
  "CONSULTATION",
  "MENTORSHIP",
  "WEBINAR",
  "CLASS",
]);

const limits = {
  cycle,
  overageBehavior: overage,
  overageSurchargeBps: z.number().nullable(),
  priceCapPerEngagementPaise: z.number().nullish(),
  maxOveragePerCyclePaise: z.number().nullable(),
};

const program = z.object({
  id: z.string(),
  contractId: z.string(),
  type: z.enum(["LICENSED_SEAT", "CREDIT_POOL"]),
  name: z.string(),
  status: z.enum(["ACTIVE", "PAUSED", "EXPIRED", "CANCELLED"]),
  coveredPlanTypes: z.array(planType),
  createdAt: z.string(),
  archivedAt: z.string().nullish(),
  licensedSeatConfig: z
    .object({
      ...limits,
      ratePerSeatPaise: z.number(),
      coveredEngagementsPerCycle: z.number().nullable(),
    })
    .nullable(),
  creditPoolConfig: z
    .object({ ...limits, creditBudgetPaise: z.number() })
    .nullable(),
  _count: z.object({ assignments: z.number() }),
});

const listed = program.extend({
  /** Only sent to a role that reads every program. */
  utilization: z
    .object({
      activeAssignments: z.number(),
      engagementsUsed: z.number(),
      consumedPaise: z.number(),
      /** Past the allowance, in the program's unit. */
      extra: z.number().default(0),
    })
    .optional(),
});

const detail = program.extend({
  locked: z.boolean(),
  /** Its places are charged on a per-person licence. */
  billedPerPerson: z.boolean().default(false),
  contract: z.object({
    id: z.string(),
    status: z.string(),
    effectiveFrom: z.string(),
    effectiveTo: z.string().nullable(),
  }),
});

const assignment = z.object({
  id: z.string(),
  status: z.string(),
  periodStart: z.string(),
  periodEnd: z.string(),
  engagementsUsed: z.number(),
  consumedPaise: z.number().default(0),
  overageCount: z.number().default(0),
  orgMembership: z.object({
    id: z.string(),
    user: z.object({ name: z.string().nullable(), email: z.string() }),
  }),
});

const assignmentDetail = z.object({
  utilizations: z.array(
    z.object({
      id: z.string(),
      engagementsConsumed: z.number(),
      wasOverage: z.boolean(),
      reversedAt: z.string().nullable(),
      createdAt: z.string(),
      priceAtBookingPaise: z.number().optional(),
    }),
  ),
});

export type ProgramRecord = z.output<typeof program>;
export type ListedProgram = z.output<typeof listed>;
export type ProgramDetail = z.output<typeof detail>;
export type Assignment = z.output<typeof assignment>;

export const programsKey = (orgId: string) => ["org-programs", orgId] as const;
export const programKey = (orgId: string, programId: string) =>
  ["org-programs", orgId, programId] as const;
export const rosterKey = (orgId: string, programId: string) =>
  ["org-programs", orgId, programId, "people"] as const;

/** Every program, ended and replaced ones included. */
export const fetchPrograms = async (orgId: string) =>
  (
    await getJson(
      orgApi(orgId, "programs?includeArchived=true"),
      z.object({ data: z.array(listed) }),
    )
  ).data;

export const fetchProgram = async (orgId: string, programId: string) =>
  (
    await getJson(
      orgApi(orgId, `programs/${programId}`),
      z.object({ program: detail }),
    )
  ).program;

export const fetchRoster = async (orgId: string, programId: string) =>
  (
    await getJson(
      orgApi(orgId, `programs/${programId}/assignments`),
      z.object({ data: z.array(assignment) }),
    )
  ).data;

export const fetchCountedSessions = async (
  orgId: string,
  programId: string,
  assignmentId: string,
) =>
  (
    await getJson(
      orgApi(orgId, `programs/${programId}/assignments/${assignmentId}`),
      z.object({ assignment: assignmentDetail }),
    )
  ).assignment.utilizations;

export const isEnded = (p: {
  status: ProgramRecord["status"];
  archivedAt?: string | null;
}) => p.status === "CANCELLED" || p.status === "EXPIRED" || !!p.archivedAt;

export const hasStarted = (a: Assignment, now = Date.now()) =>
  Date.parse(a.periodStart) <= now;

/** Only a place nobody has had or used yet; any other is cancelled and kept. */
export const isDeletable = (a: Assignment, now = Date.now()) =>
  !hasStarted(a, now) && a.engagementsUsed === 0 && a.consumedPaise === 0;

/** A place that is running or yet to start. */
export const isOnIt = (a: Assignment, now = Date.now()) =>
  (a.status === "ACTIVE" || a.status === "PAUSED") &&
  Date.parse(a.periodEnd) >= now;

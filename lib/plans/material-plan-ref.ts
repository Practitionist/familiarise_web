import type { Prisma } from "@prisma/client";

import { batchLabel, scopeLabel, scopeOf } from "./material-scope";

/**
 * Shared shape for org-materials surfaces: PlanMaterial rows are polymorphic
 * across the four plan FKs, and every consumer needs the same "which catalog
 * entry does this hang off" answer.
 */

export type MaterialPlanType =
  "CONSULTATION" | "MENTORSHIP" | "WEBINAR" | "CLASS";

export interface MaterialPlanRefInput {
  consultationPlan?: { id: string; title: string } | null;
  mentorshipPlan?: { id: string; title: string } | null;
  webinarPlan?: { id: string; title: string } | null;
  classPlan?: { id: string; title: string } | null;
}

export interface MaterialPlanRef {
  planId: string;
  title: string;
  planType: MaterialPlanType;
}

export function resolveMaterialPlanRef(
  material: MaterialPlanRefInput,
): MaterialPlanRef | null {
  if (material.consultationPlan) {
    return {
      planId: material.consultationPlan.id,
      title: material.consultationPlan.title,
      planType: "CONSULTATION",
    };
  }
  if (material.mentorshipPlan) {
    return {
      planId: material.mentorshipPlan.id,
      title: material.mentorshipPlan.title,
      planType: "MENTORSHIP",
    };
  }
  if (material.webinarPlan) {
    return {
      planId: material.webinarPlan.id,
      title: material.webinarPlan.title,
      planType: "WEBINAR",
    };
  }
  if (material.classPlan) {
    return {
      planId: material.classPlan.id,
      title: material.classPlan.title,
      planType: "CLASS",
    };
  }
  return null;
}

/** The columns `materialScopeLabelOf` reads: the scope and its batch's start. */
export const materialScopeSelect = {
  sessionOrdinal: true,
  classId: true,
  webinarId: true,
  class: { select: { schedulingPeriodStartsAt: true } },
  webinar: {
    select: {
      appointment: {
        select: {
          occurrences: {
            where: { deletedAt: null },
            orderBy: [{ ordinal: "asc" }, { startsAt: "desc" }],
            take: 1,
            select: { startsAt: true },
          },
        },
      },
    },
  },
} as const satisfies Prisma.PlanMaterialSelect;

type ScopedRow = Prisma.PlanMaterialGetPayload<{
  select: typeof materialScopeSelect;
}>;

/** A material's scope in words for an organisation list: "Whole offering", "Session 2 · All batches", … */
export function materialScopeLabelOf(
  planType: MaterialPlanType | null,
  row: ScopedRow,
  now: Date = new Date(),
): string {
  const kind =
    planType === "CLASS" ? "class" : planType === "WEBINAR" ? "webinar" : null;
  const batch = row.class
    ? batchLabel("class", row.class.schedulingPeriodStartsAt, now)
    : row.webinar
      ? batchLabel(
          "webinar",
          row.webinar.appointment?.occurrences[0]?.startsAt ?? null,
          now,
        )
      : null;
  return scopeLabel(kind, scopeOf(row), { batch });
}

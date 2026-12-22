import { CollaboratorStatus, Prisma } from "@prisma/client";
import { unstable_cache } from "next/cache";

import {
  planCollaboratorConsultantSelect,
  planCollaboratorScalars,
  planConsultantSelect,
} from "@/lib/api/plans/consultant-projection";
import { toPlain } from "@/lib/data/serialize";
import { ITEMS_PER_PAGE } from "@/lib/explore/programs";
import prisma from "@/lib/prisma";
import { publicExpertProfileWhere } from "@/lib/profiles/public-profile";
import {
  buildPlanOrderBy,
  buildPlanWhereClause,
  parsePlanFilters,
  planListBody,
  type PlanFilterParams,
} from "./plan-filters";

/** The owner's own list keeps the whole team; anyone else sees public profiles only. */
function listCollaborators(ownerView: boolean) {
  return {
    where: {
      status: CollaboratorStatus.ACCEPTED,
      ...(!ownerView && { expertProfile: publicExpertProfileWhere }),
    },
    select: {
      ...planCollaboratorScalars,
      expertProfile: { select: planCollaboratorConsultantSelect },
    },
  };
}

export function classPlanListInclude(ownerView: boolean, classes: boolean) {
  return {
    expertProfile: { select: planConsultantSelect },
    topics: true,
    classContents: true,
    collaborators: listCollaborators(ownerView),
    ...(classes && { classes: true }),
  } satisfies Prisma.ClassPlanInclude;
}

/** The list never carries who holds a seat: that is the viewer's own business. */
export function webinarPlanListInclude(ownerView: boolean) {
  return {
    expertProfile: { select: planConsultantSelect },
    topics: true,
    collaborators: listCollaborators(ownerView),
  } satisfies Prisma.WebinarPlanInclude;
}

export async function readClassPlanPage(
  filters: PlanFilterParams,
  opts: { ownerView: boolean; classes: boolean },
) {
  const where = buildPlanWhereClause(
    filters,
    opts,
  ) as Prisma.ClassPlanWhereInput;
  const orderBy = buildPlanOrderBy(filters.sort);
  const [plans, total] = await Promise.all([
    prisma.classPlan.findMany({
      relationLoadStrategy: "join",
      where,
      include: classPlanListInclude(opts.ownerView, opts.classes),
      omit: { certificateProvided: true },
      skip: filters.skip,
      take: filters.limit,
      ...(orderBy && { orderBy }),
    }),
    prisma.classPlan.count({ where }),
  ]);
  return planListBody(plans, total, filters.page, filters.limit);
}

export async function readWebinarPlanPage(
  filters: PlanFilterParams,
  opts: { ownerView: boolean },
) {
  const where = buildPlanWhereClause(
    filters,
    opts,
  ) as Prisma.WebinarPlanWhereInput;
  const orderBy = buildPlanOrderBy(filters.sort);
  const [plans, total] = await Promise.all([
    prisma.webinarPlan.findMany({
      relationLoadStrategy: "join",
      where,
      include: webinarPlanListInclude(opts.ownerView),
      omit: { certificateProvided: true },
      skip: filters.skip,
      take: filters.limit,
      ...(orderBy && { orderBy }),
    }),
    prisma.webinarPlan.count({ where }),
  ]);
  return planListBody(plans, total, filters.page, filters.limit);
}

/**
 * The unfiltered first page of both lists, in the shape the list routes answer
 * with, so `/explore/programs` can seed the browser's first query.
 */
export const getFirstProgramsPage = unstable_cache(
  async () => {
    const filters = parsePlanFilters(
      new URLSearchParams({ limit: String(ITEMS_PER_PAGE) }),
    );
    const [classes, webinars] = await Promise.all([
      readClassPlanPage(filters, { ownerView: false, classes: true }),
      readWebinarPlanPage(filters, { ownerView: false }),
    ]);
    return toPlain({ classes, webinars });
  },
  ["first-programs-page"],
  { revalidate: 120, tags: ["programs"] },
);

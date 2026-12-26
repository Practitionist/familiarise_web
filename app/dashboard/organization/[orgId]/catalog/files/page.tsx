import { redirect } from "next/navigation";
import { z } from "zod";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { withQuery } from "@/lib/navigation/with-query";
import {
  materialScopeLabelOf,
  materialScopeSelect,
  resolveMaterialPlanRef,
} from "@/lib/plans/material-plan-ref";
import prisma from "@/lib/prisma";
import { idSchema } from "@/schemas/common/id";

import { FilesPanel } from "./FilesPanel";

const PAGE_SIZE = 20;
const Search = z.object({
  page: z.coerce.number().int().min(1).catch(1),
  planId: idSchema.optional().catch(undefined),
});

/** Offerings › Files: every file on the organisation's plans, a page at a time. */
export default async function OrgFilesPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "catalog.manage",
    canHost: true,
  });
  if (access.error) redirect(`/dashboard/organization/${orgId}/home`);

  const { page, planId } = Search.parse(await searchParams);
  const plans = await readOrgPlans(orgId);
  const chosen = plans.find((p) => p.id === planId) ?? null;
  const where = { organizationId: orgId };
  const [files, total] = await Promise.all([
    // One offering's files are read by its own manager, in the order learners see.
    chosen
      ? []
      : prisma.planMaterial.findMany({
          relationLoadStrategy: "join",
          where,
          select: {
            id: true,
            originalName: true,
            fileSize: true,
            uploadedAt: true,
            consultationPlan: { select: { id: true, title: true } },
            mentorshipPlan: { select: { id: true, title: true } },
            webinarPlan: { select: { id: true, title: true } },
            classPlan: { select: { id: true, title: true } },
            ...materialScopeSelect,
          },
          orderBy: [{ uploadedAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
        }),
    prisma.planMaterial.count({ where }),
  ]);

  // A page past the end, such as after its last file was removed.
  const last = Math.ceil(total / PAGE_SIZE);
  if (!chosen && total > 0 && page > last) {
    redirect(
      withQuery(`/dashboard/organization/${orgId}/catalog/files`, {
        page: String(last),
      }),
    );
  }

  return (
    <FilesPanel
      orgId={orgId}
      sellsProducts={isHostOrgsEnabled()}
      plans={plans}
      chosen={chosen}
      total={total}
      page={page}
      pageSize={PAGE_SIZE}
      files={files.map((m) => {
        const plan = resolveMaterialPlanRef(m);
        return {
          id: m.id,
          name: m.originalName,
          size: m.fileSize,
          addedAt: m.uploadedAt.toISOString(),
          offering: plan?.title ?? null,
          scope: materialScopeLabelOf(plan?.planType ?? null, m),
        };
      })}
    />
  );
}

/** Every plan a file can be added to. */
async function readOrgPlans(orgId: string) {
  const args = {
    where: { organizationId: orgId },
    select: { id: true, title: true },
    orderBy: { title: "asc" },
  } as const;
  const [consultations, mentorships, webinars, classes] = await Promise.all([
    prisma.consultationPlan.findMany(args),
    prisma.mentorshipPlan.findMany(args),
    prisma.webinarPlan.findMany(args),
    prisma.classPlan.findMany(args),
  ]);
  const of =
    <K extends string>(kind: K) =>
    (p: { id: string; title: string }) => ({ ...p, kind });
  return [
    ...webinars.map(of("webinar")),
    ...classes.map(of("class")),
    ...consultations.map(of("consultation")),
    ...mentorships.map(of("mentorship")),
  ];
}

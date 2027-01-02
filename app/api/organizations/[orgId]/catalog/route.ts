/**
 * GET    /api/organizations/[orgId]/catalog
 * DELETE /api/organizations/[orgId]/catalog
 *
 * A new webinar or class is created by its own route, `POST
 * /api/bookings/{webinars,classes}/crud-with-plan` with `organizationId`.
 *
 * The org's OWN bookable offerings — the plans it authors and owns, as opposed
 * to `/programs`, which is the sponsor-side entitlement that funds bookings of
 * somebody else's plans.
 *
 * #778 collapsed the standalone `OrganizationPlan` table into the per-type
 * plans, so "an org's catalog" is exactly its `WebinarPlan` / `ClassPlan` rows
 * with `organizationId` set. Consultation and mentorship plans are deliberately
 * absent: both require an `expertProfileId` in the schema and so can never
 * be solely org-owned. See docs/enterprise/30-programs-and-lifecycle/05-public-pages-and-discovery.md.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { isActiveOrgExpert } from "@/lib/enterprise/membership-guards";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { soldSeatsRead } from "@/lib/booking/class-sold";
import { liveLearnerSeat } from "@/lib/booking/participants";
import { classFacts, webinarFacts } from "@/lib/data/org-offerings";
import { purgePlanSurfaces } from "@/lib/data/public-cache";

const PlanKindSchema = z.enum([
  "CONSULTATION",
  "MENTORSHIP",
  "WEBINAR",
  "CLASS",
]);
type PlanKind = z.infer<typeof PlanKindSchema>;

const PLAN_NOUN: Record<PlanKind, string> = {
  CONSULTATION: "consultation",
  MENTORSHIP: "mentorship",
  WEBINAR: "webinar",
  CLASS: "class",
};

type PlanScope = { id: { in: string[] }; organizationId: string };

function readPlanOwners(tx: Tx, kind: PlanKind, where: PlanScope) {
  const args = {
    where,
    select: { expertProfileId: true, organizationId: true },
  } as const;
  switch (kind) {
    case "CONSULTATION":
      return tx.consultationPlan.findMany(args);
    case "MENTORSHIP":
      return tx.mentorshipPlan.findMany(args);
    case "WEBINAR":
      return tx.webinarPlan.findMany(args);
    case "CLASS":
      return tx.classPlan.findMany(args);
  }
}

function setPlansArchivedAt(
  tx: Tx,
  kind: PlanKind,
  where: PlanScope,
  archivedAt: Date | null,
) {
  const args = { where, data: { archivedAt } };
  switch (kind) {
    case "CONSULTATION":
      return tx.consultationPlan.updateMany(args);
    case "MENTORSHIP":
      return tx.mentorshipPlan.updateMany(args);
    case "WEBINAR":
      return tx.webinarPlan.updateMany(args);
    case "CLASS":
      return tx.classPlan.updateMany(args);
  }
}

/** The expert who gives it, named even after they have left the organisation. */
const EXPERT = {
  select: { id: true, userId: true, user: { select: { name: true } } },
} as const;

/** What the catalog lists of a 1:1 or mentorship plan. */
const ONE_TO_ONE_ROW = {
  id: true,
  title: true,
  pricePaise: true,
  visibility: true,
  status: true,
  archivedAt: true,
  expertProfileId: true,
  expertProfile: EXPERT,
  _count: { select: { topics: true } },
} as const;

/** A webinar's or class's group, as `webinarFacts` and `classFacts` read it. */
const groupSelect = () =>
  ({
    id: true,
    status: true,
    maxParticipants: true,
    appointment: {
      select: {
        occurrences: {
          where: { deletedAt: null },
          select: {
            ordinal: true,
            startsAt: true,
            endsAt: true,
            isTentative: true,
            completionStatus: true,
            hostCancelledAt: true,
            voidedAt: true,
            seatsSettledAt: true,
            outcome: true,
            outcomeConfirmedAt: true,
          },
          orderBy: { startsAt: "asc" },
        },
        _count: { select: { participants: { where: liveLearnerSeat() } } },
      },
    },
  }) satisfies Prisma.WebinarSelect & Prisma.ClassSelect;

/** A class's groups, with what their seats bought: whether one is over depends on it. */
const classGroupSelect = () => {
  const { appointment, ...group } = groupSelect();
  return {
    ...group,
    schedulingPeriodEndsAt: true,
    appointment: {
      select: { ...appointment.select, participants: soldSeatsRead() },
    },
  } satisfies Prisma.ClassSelect;
};

/** A group's first session that still counts, which tells two groups of one offering apart. */
const firstStart = (
  appointment: {
    occurrences: (Parameters<typeof isDeadOccurrence>[0] & {
      startsAt: Date;
    })[];
  } | null,
) =>
  appointment?.occurrences.find((o) => !isDeadOccurrence(o))?.startsAt ?? null;

const RemoveBodySchema = z.object({
  kind: PlanKindSchema,
  planIds: z.array(z.string().min(1)).min(1).max(100),
});

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "catalog.manage",
    canHost: true,
  });
  if (access.error) return access.error;

  // Archived plans are hidden unless explicitly asked for, so the catalog reads
  // as "what we currently sell" while the history stays reachable.
  const url = new URL(req.url);
  const includeArchived = url.searchParams.get("includeArchived") === "true";
  const archiveFilter = includeArchived ? {} : { archivedAt: null };

  const oneToOne = {
    relationLoadStrategy: "join",
    where: { organizationId: orgId, ...archiveFilter },
    orderBy: { createdAt: "desc" },
    select: ONE_TO_ONE_ROW,
  } as const;
  const [consultations, mentorships, webinars, classes] = await Promise.all([
    prisma.consultationPlan.findMany(oneToOne),
    prisma.mentorshipPlan.findMany(oneToOne),
    prisma.webinarPlan.findMany({
      relationLoadStrategy: "join",
      where: { organizationId: orgId, ...archiveFilter },
      orderBy: { createdAt: "desc" },
      include: {
        expertProfile: EXPERT,
        webinars: { select: groupSelect() },
        _count: { select: { topics: true } },
      },
      omit: { certificateProvided: true },
    }),
    prisma.classPlan.findMany({
      relationLoadStrategy: "join",
      where: { organizationId: orgId, ...archiveFilter },
      orderBy: { createdAt: "desc" },
      include: {
        expertProfile: EXPERT,
        classes: { select: classGroupSelect() },
        _count: { select: { topics: true } },
      },
      omit: { certificateProvided: true },
    }),
  ]);

  const now = new Date();
  // BigInt is not JSON-serializable — paise cross the wire as strings, matching
  // the money convention the rest of the org surfaces use.
  return NextResponse.json({
    consultations: consultations.map((c) => ({
      ...withSettlementCurrency(c),
      pricePaise: c.pricePaise.toString(),
    })),
    mentorships: mentorships.map((m) => ({
      ...withSettlementCurrency(m),
      pricePaise: m.pricePaise.toString(),
    })),
    webinars: webinars.map((w) => ({
      ...withSettlementCurrency(w),
      pricePaise: w.pricePaise.toString(),
      webinars: w.webinars.map(({ id, status, appointment }) => ({
        id,
        status,
        startsAt: firstStart(appointment),
      })),
      facts: webinarFacts(w.webinars, w, now),
    })),
    classes: classes.map((c) => ({
      ...withSettlementCurrency(c),
      pricePaise: c.pricePaise.toString(),
      // A class with a live seat is moved, not planned.
      classes: c.classes.map(({ id, status, appointment }) => ({
        id,
        status,
        startsAt: firstStart(appointment),
        sold: (appointment?._count.participants ?? 0) > 0,
      })),
      facts: classFacts(c.classes, c, now),
    })),
  });
}

/**
 * Withdraw plans from the catalog, or put them back.
 *
 * ARCHIVES rather than deletes, always. The plan FK chain is `onDelete:
 * Cascade` the whole way down — `WebinarPlan` → `Webinar` → `Appointment` →
 * `Payment` — so removing a booked plan would physically destroy settled money
 * records. A plan row is also the TERMS of every sale made against it, which
 * past appointments, invoices and earnings still resolve by reading it.
 *
 * There is deliberately no hard-delete path even for a never-booked plan. One
 * code path cannot trip the cascade; two invite a future edit that misses a
 * reference (materials, collaborators) and turns a catalog button into a
 * history shredder. An unused plan simply sits archived, which costs nothing.
 *
 * `?restore=true` reverses it.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "catalog.manage",
    canHost: true,
    requireActive: true,
  });
  if (access.error) return access.error;

  const parsed = RemoveBodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { kind, planIds } = parsed.data;
  const restore = new URL(req.url).searchParams.get("restore") === "true";
  const archivedAt = restore ? null : new Date();

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      // Scoped by organizationId as well as id, so a stolen id from another
      // tenant matches nothing rather than touching their row.
      const scope = { id: { in: planIds }, organizationId: orgId };

      const touched = await readPlanOwners(tx, kind, scope);
      for (const { expertProfileId } of restore ? touched : []) {
        if (
          expertProfileId &&
          !(await isActiveOrgExpert(tx, orgId, expertProfileId))
        ) {
          return { refused: true as const };
        }
      }

      const { count: affected } = await setPlansArchivedAt(
        tx,
        kind,
        scope,
        archivedAt,
      );

      if (affected > 0) {
        await tx.orgAuditLog.create({
          data: {
            organizationId: orgId,
            actorOrgMembershipId: access.member.id,
            category: "CATALOG",
            action: restore
              ? AUDIT_ACTIONS.CATALOG.CATALOG_PLAN_RESTORED
              : AUDIT_ACTIONS.CATALOG.CATALOG_PLAN_DEACTIVATED,
            description: `${affected} ${PLAN_NOUN[kind]} plan(s) ${restore ? "restored to" : "withdrawn from"} the catalog`,
            details: { kind, planIds },
          },
        });
      }

      return { affected, touched };
    });
    if ("refused" in outcome) {
      return NextResponse.json(
        {
          error:
            "The expert who delivers this offering is not active in your organization, so it can't go back on sale.",
          code: "PLAN_EXPERT_NOT_ACTIVE",
        },
        { status: 409 },
      );
    }

    const { affected: count, touched } = outcome;
    if (count > 0) await purgePlanSurfaces(touched);
    return NextResponse.json(
      restore ? { restored: count } : { archived: count },
    );
  } catch (err) {
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" }, extra: { orgId, kind, planIds } },
    );
    throw err;
  }
}

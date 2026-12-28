/**
 * Data layer for /dashboard/organization/[orgId]/compensation (EXPERT per-org
 * view). Server-only reads extracted out of the RSC page (repo convention:
 * lib/data/* for RSC read-fetchers) so the page is a thin renderer and the
 * queries are reusable + testable. #754 / #777 §D.
 *
 * Earnings are read fresh per request — money state is never cached (v2
 * money-safety rule).
 */
import prisma from "@/lib/prisma";
import { toPlain } from "@/lib/data/serialize";
import {
  isScopedRateCardResolutionEnabled,
  resolveEffectiveRateCard,
} from "@/lib/api/organizations/rate-card";
import type { CoveredPlanType, PayoutRecipient } from "@prisma/client";

/** Where the expert's split comes from, for the Compensation copy. */
function rateCardSource(
  appliedId: string | null,
  overrideId: string | null,
): "platformDefault" | "yours" | "orgDefault" {
  if (appliedId === null) return "platformDefault";
  return appliedId === overrideId ? "yours" : "orgDefault";
}

const SCOPED_CARD_TAKE = 20;

/** Titles of the plans a plan-scoped card names, read within this org only. */
async function scopedPlanTitles(
  orgId: string,
  cards: { planType: CoveredPlanType | null; planId: string | null }[],
): Promise<Map<string, string>> {
  const idsOf = (type: CoveredPlanType) =>
    cards.flatMap((c) => (c.planType === type && c.planId ? [c.planId] : []));
  const where = (ids: string[]) => ({
    id: { in: ids },
    organizationId: orgId,
  });
  const select = { id: true, title: true } as const;
  const titles = new Map<string, string>();
  const add = (rows: { id: string; title: string }[]) =>
    rows.forEach((r) => titles.set(r.id, r.title));

  const consultation = idsOf("CONSULTATION");
  if (consultation.length > 0) {
    add(
      await prisma.consultationPlan.findMany({
        where: where(consultation),
        select,
      }),
    );
  }
  const mentorship = idsOf("MENTORSHIP");
  if (mentorship.length > 0) {
    add(
      await prisma.mentorshipPlan.findMany({
        where: where(mentorship),
        select,
      }),
    );
  }
  const webinar = idsOf("WEBINAR");
  if (webinar.length > 0) {
    add(await prisma.webinarPlan.findMany({ where: where(webinar), select }));
  }
  const klass = idsOf("CLASS");
  if (klass.length > 0) {
    add(await prisma.classPlan.findMany({ where: where(klass), select }));
  }
  return titles;
}

export async function getMyArrangementData(params: {
  orgId: string;
  payoutRecipient: PayoutRecipient;
  expertProfileId: string | null;
  rateCardOverrideId: string | null;
}) {
  const { orgId, payoutRecipient, expertProfileId, rateCardOverrideId } =
    params;
  const now = new Date();

  // #1851 owner decision — the expert sees only the split that applies to
  // THEM: their membership override when the org set one, else the org's
  // default card, else the platform default. Same resolver settlement uses,
  // and only the three bps plus when it took effect leave this function; no
  // other expert's card and no card list.
  const resolved = await resolveEffectiveRateCard(prisma, {
    orgId,
    membershipOverrideId: rateCardOverrideId,
    at: now,
  });
  const appliedCard = resolved.rateCardId
    ? await prisma.rateCard.findUnique({
        where: { id: resolved.rateCardId },
        select: { effectiveFrom: true },
      })
    : null;
  const rateCard = {
    platformBps: resolved.platformBps,
    orgBps: resolved.orgBps,
    expertBps: resolved.expertBps,
    effectiveFrom: appliedCard?.effectiveFrom ?? null,
    source: rateCardSource(resolved.rateCardId, rateCardOverrideId),
  };

  // The narrower cards that can apply to this expert's bookings: none while a
  // membership override outranks them or settlement ignores scoped cards.
  const overrideWins = rateCard.source === "yours";
  const scopedCards =
    overrideWins || !isScopedRateCardResolutionEnabled()
      ? []
      : await prisma.rateCard.findMany({
          where: {
            id: {
              notIn: [resolved.rateCardId, rateCardOverrideId].filter(
                (id): id is string => id !== null,
              ),
            },
            effectiveFrom: { lte: now },
            AND: [
              { OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
              {
                OR: [
                  {
                    ownerOrgId: orgId,
                    OR: [
                      { planType: { not: null } },
                      { planId: { not: null } },
                    ],
                  },
                  {
                    ownerContract: { organizationId: orgId, status: "ACTIVE" },
                  },
                ],
              },
            ],
          },
          orderBy: { effectiveFrom: "desc" },
          take: SCOPED_CARD_TAKE,
          select: {
            id: true,
            planType: true,
            planId: true,
            platformBps: true,
            orgBps: true,
            expertBps: true,
            effectiveFrom: true,
            ownerContract: { select: { effectiveFrom: true } },
          },
        });
  const planTitles = await scopedPlanTitles(orgId, scopedCards);
  const scopedRateCards = scopedCards.map((card) => {
    const base = {
      id: card.id,
      platformBps: card.platformBps,
      orgBps: card.orgBps,
      expertBps: card.expertBps,
    };
    if (card.ownerContract) {
      return {
        ...base,
        scope: "contract" as const,
        contractEffectiveFrom: card.ownerContract.effectiveFrom,
        planType: card.planType,
        planTitle: card.planId ? (planTitles.get(card.planId) ?? null) : null,
        planSpecific: card.planId !== null,
      };
    }
    if (card.planId) {
      return {
        ...base,
        scope: "plan" as const,
        planType: card.planType,
        planTitle: planTitles.get(card.planId) ?? null,
      };
    }
    return {
      ...base,
      scope: "planType" as const,
      planType: card.planType,
      planTitle: null,
    };
  });

  const payoutAccount =
    payoutRecipient === "ORGANIZATION"
      ? await prisma.organizationPayoutAccount.findUnique({
          where: { organizationId: orgId },
          select: { bankName: true, accountNumberLast4: true, status: true },
        })
      : null;

  // This expert's recent earnings that settled through the org, or came from a plan it owns: a card
  // that gives the org nothing writes no organisation row. Co-hosting elsewhere is not the org's.
  const ownedByOrg = { organizationId: orgId };
  const earnings = expertProfileId
    ? await prisma.expertEarnings.findMany({
        relationLoadStrategy: "join",
        where: {
          expertProfileId,
          payment: {
            OR: [
              {
                organizationEarnings: {
                  some: { organizationId: orgId, expertProfileId },
                },
              },
              {
                appointment: {
                  OR: [
                    { consultation: { consultationPlan: ownedByOrg } },
                    { mentorship: { mentorshipPlan: ownedByOrg } },
                    { webinar: { webinarPlan: ownedByOrg } },
                    { class: { classPlan: ownedByOrg } },
                  ],
                },
              },
            ],
          },
        },
        orderBy: { createdAt: "desc" },
        take: 20,
        include: {
          payment: {
            select: {
              id: true,
              createdAt: true,
              appointment: {
                select: {
                  id: true,
                  appointmentType: true,
                  // Booked through the organisation, or with the expert directly.
                  organizationId: true,
                  consultation: {
                    select: { consultationPlan: { select: { title: true } } },
                  },
                  mentorship: {
                    select: { mentorshipPlan: { select: { title: true } } },
                  },
                  webinar: {
                    select: { webinarPlan: { select: { title: true } } },
                  },
                  class: {
                    select: { classPlan: { select: { title: true } } },
                  },
                },
              },
            },
          },
        },
      })
    : [];

  // toPlain — rateCard/earnings rows carry an inspect symbol (see serialize.ts)
  return toPlain({
    rateCard,
    scopedRateCards,
    payoutAccount,
    earnings,
  });
}

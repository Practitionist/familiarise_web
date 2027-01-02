/**
 * A sponsored request that read the membership before the member was removed stands, at the request and the paid trial
 * door: it is the same as a request made first and a removal after it. One sent after the removal is refused. Real Postgres.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-request-doors";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { holdOpen } from "../erasure-harness";
import { learnerSeat, waitForLockWaiters } from "../seed";
import { futureAt, HOUR_MS, seedHost } from "./harness";
import {
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";
import { sessionUser } from "./harness-edges";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async () => {
    const id = `order_${globalThis.crypto.randomUUID()}`;
    return { id, client_secret: id };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));

import { POST as requestTrial } from "../../../app/api/trials/route";
import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";
import { removeMember } from "../../../lib/enterprise/member-removal";

/** A learner in a sponsoring organisation, and its owner's removal of them. */
async function sponsoredBuyer() {
  const buyer = await seedBuyer();
  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Member",
  };
  const org = await prisma.organization.create({
    data: {
      name: "Database tier sponsor",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
      canSponsor: true,
    },
  });
  const join = async (userId: string, role: "OWNER" | "MEMBER") =>
    prisma.orgMembership.create({
      data: {
        userId,
        organizationId: org.id,
        role,
        ...(await learnerSeat(userId)),
      },
    });
  const owner = await seedBuyer();
  const ownerPlace = await join(owner.userId, "OWNER");
  const place = await join(buyer.userId, "MEMBER");
  const remove = () =>
    removeMember({
      orgId: org.id,
      memberId: place.id,
      actor: { orgMembershipId: ownerPlace.id, role: "OWNER" },
      actorUserId: owner.userId,
      force: true,
    });
  return { buyer, organizationId: org.id, remove };
}
type Sponsored = Awaited<ReturnType<typeof sponsoredBuyer>>;

const post = (path: string, body: object) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": randomUUID(),
    },
    body: JSON.stringify(body),
  });

/** Each door for a new expert: the table it writes first, how it is asked, and what of the organisation's it leaves. */
const DOORS = [
  {
    name: "a request",
    inserts: "Consultation",
    open: async ({ organizationId }: Sponsored) => {
      const host = await seedHost();
      await publishEveryHour(host);
      await prisma.expertProfile.update({
        where: { id: host.expertProfileId },
        data: { bookingMode: "REQUEST" },
      });
      const plan = await seedConsultationPlan(host, "Sponsored request");
      const published = await prisma.availabilityWindowCustom.findFirstOrThrow({
        where: { expertProfileId: host.expertProfileId },
        select: { id: true },
      });
      const startsAt = futureAt(4, 11);
      return {
        ask: () =>
          requestForApproval(
            post("/api/scheduling/request-for-approval", {
              expertProfileId: host.expertProfileId,
              consultationPlanId: plan.id,
              availabilityWindowCustomId: published.id,
              startsAt: startsAt.toISOString(),
              endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
              organizationId,
            }),
          ),
        sponsored: () =>
          prisma.appointment.count({
            where: {
              organizationId,
              consultation: { consultationPlanId: plan.id, status: "PENDING" },
            },
          }),
      };
    },
  },
  {
    name: "a paid trial",
    inserts: "Trial",
    open: async ({ buyer, organizationId }: Sponsored) => {
      const host = await seedHost();
      await publishEveryHour(host);
      const plan = await prisma.mentorshipPlan.create({
        data: {
          title: "Sponsored trial",
          pricePaise: BigInt(400_000),
          expertProfileId: host.expertProfileId,
          sessionsPerWeek: 1,
          durationInMonths: 1,
          sessionDurationInHours: 1,
          totalSessions: 4,
          trialEnabled: true,
          trialDurationMinutes: 30,
          trialPricePaise: BigInt(50_000),
        },
      });
      const startsAt = futureAt(3, 10);
      return {
        ask: () =>
          requestTrial(
            post("/api/trials", {
              learnerProfileId: buyer.learnerProfileId,
              expertProfileId: host.expertProfileId,
              mentorshipPlanId: plan.id,
              slot: {
                startsAt: startsAt.toISOString(),
                endsAt: new Date(
                  startsAt.getTime() + HOUR_MS / 2,
                ).toISOString(),
              },
              organizationId,
            }),
          ),
        sponsored: () =>
          prisma.trial.count({
            where: { organizationId, mentorshipPlanId: plan.id },
          }),
      };
    },
  },
] as const;

describe.each(DOORS)(
  "$name sponsored by an organisation",
  ({ open, inserts }) => {
    it("stands when the member is removed between its checks and its commit, and not after", async () => {
      const member = await sponsoredBuyer();
      const { ask, sponsored } = await open(member);
      // The request stops at its own insert, the first write after it read the membership.
      const table = await holdOpen((tx) =>
        tx.$executeRawUnsafe(`LOCK TABLE "${inserts}" IN SHARE MODE`),
      );
      const asked = ask();
      try {
        await waitForLockWaiters(1);
        expect(await member.remove()).toMatchObject({ removed: true });
      } finally {
        await table.release();
      }

      expect((await asked).status).toBe(201);
      expect(await sponsored()).toBe(1);

      const next = await open(member);
      expect((await next.ask()).status).toBe(403);
      expect(await next.sponsored()).toBe(0);
    });
  },
);

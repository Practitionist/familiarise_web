/**
 * Import first in a suite that books a mentorship an organisation pays for and places its sessions: it registers the
 * mocks for the checkout's edges (the gateway, consent and notices) before those modules load.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { vi } from "vitest";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).consentGrantedMock(),
);
const noop = vi.hoisted(
  () => async () =>
    (
      await vi.importActual<typeof import("../../fixtures/noop-module")>(
        "../../fixtures/noop-module",
      )
    ).noopModule(),
);
vi.mock("../../../lib/novu", noop);
vi.mock("../../../lib/novu/org-workflows", noop);
vi.mock("../../../lib/stream/access-revocation", noop);

import { recordMentorshipAllocationCap } from "../../../lib/booking/allocation/commit/mentorship-cap";
import { handleCheckout } from "../../../lib/payments/checkout";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import { publishEveryHour, seedBuyer } from "../booking/harness-host";
import {
  type seedInvoicedMember,
  seedLicensedMember,
  seedWalletMember,
} from "../booking/harness-overage";

export type CheckoutBody = Parameters<typeof handleCheckout>[0];
export type PoolTerms = Prisma.CreditPoolConfigUncheckedUpdateManyInput;
export type SeatTerms = Prisma.LicensedSeatConfigUncheckedUpdateManyInput;

export const ofOrg = (orgId: string) => ({
  program: { contract: { organizationId: orgId } },
});

/** A member of a wallet organisation whose credit pool covers every kind of booking on these terms. */
export async function poolMember(
  terms: PoolTerms,
  seed: typeof seedInvoicedMember = (id) => seedWalletMember(id, 10_000_000),
) {
  const buyer = await seedBuyer();
  const { orgId } = await seed(buyer.userId);
  await prisma.creditPoolConfig.updateMany({
    where: ofOrg(orgId),
    data: { overageSurchargeBps: 1_000, ...terms },
  });
  return coversEverything(buyer, orgId);
}

/** A member of a licensed organisation whose seat covers `cap` sessions of any kind on these terms. */
export async function seatMember(cap: number, terms: SeatTerms) {
  const buyer = await seedBuyer();
  const { orgId } = await seedLicensedMember(buyer.userId, cap);
  await prisma.licensedSeatConfig.updateMany({
    where: ofOrg(orgId),
    data: { overageSurchargeBps: 1_000, ...terms },
  });
  return coversEverything(buyer, orgId);
}

async function coversEverything(
  buyer: Awaited<ReturnType<typeof seedBuyer>>,
  orgId: string,
) {
  await prisma.program.updateMany({
    where: { contract: { organizationId: orgId } },
    data: { coveredPlanTypes: [] },
  });
  return { ...buyer, orgId };
}
export type Member = Awaited<ReturnType<typeof coversEverything>>;

export const book = (member: Member, body: CheckoutBody) =>
  handleCheckout({ ...body, organizationId: member.orgId }, member.userId);

/** A mentorship of `sessions` weekly sessions at `pricePaise`, on a host who publishes every hour. */
export async function mentorship(pricePaise: number, sessions: 4 | 8) {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Quoted mentorship",
      pricePaise,
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: sessions / 4,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: sessions,
    },
  });
  const body = {
    appointmentType: "MENTORSHIP" as const,
    planId: plan.id,
    paymentGateway: "RAZORPAY" as const,
    clientIdempotencyKey: `q-${randomUUID()}`,
    consumerStateCode: "29",
  };
  return { host, body };
}
export type Sold = Awaited<ReturnType<typeof mentorship>>;

/** The expert places sessions `from`..`to` of the member's mentorship, metered as the allocator meters them. */
export async function place(
  member: Member,
  { host }: Sold,
  from: number,
  to = from,
) {
  const { id, appointment } = await prisma.mentorship.findFirstOrThrow({
    where: { requestedById: member.learnerProfileId },
    select: { id: true, appointment: { select: { id: true } } },
  });
  return prisma.$transaction(async (tx) => {
    const sessions = await tx.appointmentOccurrence.createManyAndReturn({
      data: Array.from({ length: to - from + 1 }, (_, i) => from + i).map(
        (ordinal) => ({
          appointmentId: appointment!.id,
          ordinal,
          startsAt: futureAt(6 + ordinal, 10),
          endsAt: new Date(futureAt(6 + ordinal, 10).getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId: host.expertProfileId,
        }),
      ),
      select: { id: true },
    });
    return recordMentorshipAllocationCap(
      tx,
      id,
      member.userId,
      sessions.map((s) => s.id),
    );
  });
}

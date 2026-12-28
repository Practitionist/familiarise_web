/**
 * Who is paid for a co-host's slice: the expert on an outside plan, their
 * organisation on its own plan. Real Postgres, disposable CI database only.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createEarningsFromPayment,
  planEarningsForPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts/earnings-service";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";
import { seedOrgWithExpert } from "../enterprise/harness-org";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

/** A salaried expert of an organisation with a 10/30/60 card, co-hosting at 30% of a ₹1,000 seat stamped at a 20% fee. */
async function sellCohostedSeat(owner: "friend" | "own organisation") {
  const angela = await seedHost();
  const { orgId } = await seedOrgWithExpert(angela);
  await prisma.orgMembership.updateMany({
    where: { organizationId: orgId, expertProfileId: angela.expertProfileId },
    data: { payoutRecipient: "ORGANIZATION" },
  });
  await prisma.rateCard.create({
    data: {
      ownerOrgId: orgId,
      platformBps: 1_000,
      orgBps: 3_000,
      expertBps: 6_000,
      effectiveFrom: new Date(Date.now() - 60_000),
    },
  });
  const webinar = await seedWebinar({ capacity: 20, price: 100_000 });
  if (owner === "own organisation") {
    await prisma.webinarPlan.update({
      where: { id: webinar.planId },
      data: { organizationId: orgId },
    });
  }
  const { id } = await prisma.collaborator.create({
    data: {
      expertProfileId: angela.expertProfileId,
      collaboratorType: "WEBINAR",
      webinarPlanId: webinar.planId,
      role: "CO_HOST",
      tier: "PRESENTER",
      revenueShareBps: 3_000,
    },
  });
  await prisma.collaborator.update({
    where: { id },
    data: { status: "ACCEPTED" },
  });
  // Later than the accept, so the team as of the sale holds the co-host.
  const teamAt = new Date(Date.now() + 1_000);
  const { payment } = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
    pricePaise: 100_000,
  });
  await prisma.payment.update({
    where: { id: payment.id },
    data: { platformFeeBps: 2_000 },
  });

  const planned = await planEarningsForPayment(payment.id, teamAt, "WEBINAR");
  const resolved = await resolvePaymentForEarnings(
    { id: payment.id },
    "WEBINAR",
  );
  if (!resolved) throw new Error("No booking to settle");
  await createEarningsFromPayment({
    payment: resolved.paymentForEarnings,
    appointmentType: resolved.earningsAppointmentType,
    teamAt,
  });

  const where = {
    paymentId: payment.id,
    expertProfileId: angela.expertProfileId,
  };
  const [own, organisation] = await Promise.all([
    prisma.expertEarnings.findFirstOrThrow({ where }),
    prisma.organizationEarnings.findMany({ where }),
  ]);
  return {
    plannedOrganisation: planned?.partySettlements.find(
      (p) => p.expertProfileId === angela.expertProfileId,
    )?.organizationId,
    fee: Number(own.platformFeePaise),
    expert: Number(own.expertSharePaise),
    organisation: organisation.map((row) => ({
      isTheirs: row.organizationId === orgId,
      share: Number(row.orgSharePaise),
    })),
  };
}

describe("a salaried expert's co-hosting share", () => {
  it("is theirs on a friend's webinar: ₹300 at the stamped 20% pays them ₹240 and their organisation nothing", async () => {
    expect(await sellCohostedSeat("friend")).toEqual({
      plannedOrganisation: null,
      fee: 6_000,
      expert: 24_000,
      organisation: [],
    });
  });

  it("stays their organisation's on its own webinar", async () => {
    expect(await sellCohostedSeat("own organisation")).toMatchObject({
      expert: 0,
      organisation: [{ isTheirs: true, share: 27_000 }],
    });
  });
});

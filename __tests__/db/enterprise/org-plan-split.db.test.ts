/**
 * The split of a 1:1 sale on real Postgres, for an expert who hosts at two
 * organisations: an organisation's plan pays the organisation that owns it, and a
 * personal plan pays the expert's oldest host membership.
 */
import { describe, expect, it, vi } from "vitest";

import {
  createEarningsFromPayment,
  planEarningsForPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts/earnings-service";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import {
  seedBookedOneToOne,
  seedBookedTrial,
  seedOrgWithExpert,
} from "./harness-org";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

/** ₹1,000.00, split 10/30/60 by the older organisation and 10/5/85 by the newer. */
async function seedTwoHosts() {
  const host = await seedHost();
  const older = await seedOrgWithExpert(host);
  const newer = await seedOrgWithExpert(host);
  const card = (ownerOrgId: string, orgBps: number) =>
    prisma.rateCard.create({
      data: {
        ownerOrgId,
        platformBps: 1_000,
        orgBps,
        expertBps: 9_000 - orgBps,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
    });
  await card(older.orgId, 3_000);
  await card(newer.orgId, 500);
  return { host, older: older.orgId, newer: newer.orgId };
}

async function settle(
  paymentId: string,
  type: "CONSULTATION" | "MENTORSHIP" | "TRIAL",
) {
  const planned = await planEarningsForPayment(paymentId, new Date(), type);
  const resolved = await resolvePaymentForEarnings({ id: paymentId }, type);
  if (!resolved) throw new Error("No booking to settle");
  await createEarningsFromPayment({
    payment: resolved.paymentForEarnings,
    appointmentType: resolved.earningsAppointmentType,
    teamAt: new Date(),
  });
  const org = await prisma.organizationEarnings.findMany({
    where: { paymentId },
    select: { organizationId: true, orgSharePaise: true },
  });
  const expert = await prisma.expertEarnings.aggregate({
    where: { paymentId },
    _sum: { expertSharePaise: true },
  });
  return {
    plannedOrg: planned?.orgSplit?.organizationId,
    organizations: [...new Set(org.map((row) => row.organizationId))],
    orgSharePaise: org.reduce((sum, row) => sum + Number(row.orgSharePaise), 0),
    expertSharePaise: Number(expert._sum.expertSharePaise),
  };
}

async function sell(
  kind: "consultation" | "mentorship",
  owner: "newer" | "personal",
) {
  const hosts = await seedTwoHosts();
  const orgId = owner === "newer" ? hosts.newer : null;
  const booking = await seedBookedOneToOne(hosts.host, orgId, { kind });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId: booking.appointmentId },
    select: { id: true },
  });
  const type = kind === "consultation" ? "CONSULTATION" : "MENTORSHIP";
  return { ...hosts, split: await settle(payment.id, type) };
}

describe.each(["consultation", "mentorship"] as const)("a %s", (kind) => {
  it("on an organisation's plan pays that organisation by its card", async () => {
    const { newer, split } = await sell(kind, "newer");

    expect(split).toEqual({
      plannedOrg: newer,
      organizations: [newer],
      orgSharePaise: 5_000,
      expertSharePaise: 85_000,
    });
  });

  it("on a personal plan pays the oldest host membership", async () => {
    const { older, split } = await sell(kind, "personal");

    expect(split).toEqual({
      plannedOrg: older,
      organizations: [older],
      orgSharePaise: 30_000,
      expertSharePaise: 60_000,
    });
  });
});

it("a paid trial on an organisation's plan pays that organisation", async () => {
  const { host, newer } = await seedTwoHosts();
  const trial = await seedBookedTrial(host, newer, undefined, {
    paidPaise: 100_000,
  });

  expect(await settle(trial.paymentId ?? "", "TRIAL")).toMatchObject({
    plannedOrg: newer,
    organizations: [newer],
  });
});

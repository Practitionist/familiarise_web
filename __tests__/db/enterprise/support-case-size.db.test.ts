/**
 * A support case on a booking an organisation paid for is sized from the full price, on Postgres: the sponsor's payment
 * is written in its member's name, so the caller's own payment is the one that funded the seat.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import "../booking/harness-cancel-route";

import { handleCheckout } from "../../../lib/payments/checkout";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { buildSupportContext } from "../../../lib/support/context";
import { futureAt, seedHost } from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "../booking/harness-host";
import {
  seedInvoicedMember,
  seedLicensedMember,
  seedWalletMember,
} from "../booking/harness-overage";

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
vi.mock("../../../lib/novu/org-workflows", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

runAsRegisteredPlatform();

it.each([
  ["its wallet", seedWalletMember],
  ["its monthly invoice", seedInvoicedMember],
  ["its licence", seedLicensedMember],
] as const)(
  "an organisation that pays from %s has its member's case sized at the seat's price",
  async (_, seedMember) => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await seedConsultationPlan(host, "Sponsored consultation");
    const buyer = await seedBuyer();
    const { orgId } = await seedMember(buyer.userId, 500_000);
    await prisma.organizationTaxInfo.create({
      data: { organizationId: orgId, gstStateCode: "29" },
    });
    await prisma.orgDomainClaim.create({
      data: {
        organizationId: orgId,
        domain: `${randomUUID()}.example.invalid`,
        verificationToken: randomUUID(),
        verifiedAt: new Date(),
      },
    });

    await handleCheckout(
      {
        ...consultationCheckout(
          plan.id,
          futureAt(6, 10),
          `org-${randomUUID()}`,
        ),
        organizationId: orgId,
      },
      buyer.userId,
    );
    const seat = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { userId: buyer.userId, role: "LEARNER" },
      select: {
        appointmentId: true,
        payment: { select: { id: true, amountPaise: true, userId: true } },
      },
    });

    expect(seat.payment?.userId).toBe(buyer.userId);
    expect(Number(seat.payment?.amountPaise)).toBeGreaterThanOrEqual(100_000);
    expect(
      await buildSupportContext("db-tier", seat.appointmentId, buyer.userId),
    ).toMatchObject({
      paymentId: seat.payment?.id,
      paymentAmountPaise: Number(seat.payment?.amountPaise),
    });
  },
);

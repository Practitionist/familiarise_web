/**
 * What the organisation's Payouts and Stop payouts pages read and send, through
 * the routes themselves on real Postgres.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { EarningStatus, OrgRole, Prisma } from "@prisma/client";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.stubEnv("ENABLE_HOST_ORGS", "true");

import { GET as getEarnings } from "../../../app/api/organizations/[orgId]/earnings/route";
import { GET as getChange } from "../../../app/api/organizations/[orgId]/payout-account/freeze/route";
import { PUT as putAccount } from "../../../app/api/organizations/[orgId]/payout-account/route";
import {
  GET as getPayout,
  PATCH as patchPayout,
} from "../../../app/api/organizations/[orgId]/payouts/[payoutId]/route";
import { GET as getReady } from "../../../app/api/organizations/[orgId]/payouts/ready/route";
import {
  GET as getPayouts,
  POST as postPayout,
} from "../../../app/api/organizations/[orgId]/payouts/route";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import {
  clawbackRecoveredPaise,
  ORG_CLAWBACK_KEY_PREFIX,
} from "../../../lib/payments/payouts/clawback-recovery";
import prisma from "../../../lib/prisma";
import { NextRequest } from "next/server";
import { seedHost, type SeededHost } from "../booking/harness";
import { seedUser } from "../seed";
import {
  addMember,
  daysFromNow,
  jsonRequest,
  seedSponsorOrg,
  signIn,
  type SponsorOrg,
} from "./harness-sponsor";

afterAll(() => prisma.$disconnect());

const url = (query = "") => new NextRequest(`http://localhost/x${query}`);
const of = (orgId: string) => ({ params: Promise.resolve({ orgId }) });
const one = (orgId: string, payoutId: string) => ({
  params: Promise.resolve({ orgId, payoutId }),
});

async function hostOrg(): Promise<SponsorOrg> {
  const org = await seedSponsorOrg();
  await prisma.organization.update({
    where: { id: org.orgId },
    data: { canHost: true, name: "Nilgiri Academy" },
  });
  return org;
}

async function bankAccount(orgId: string, data: object = {}) {
  return prisma.organizationPayoutAccount.create({
    data: {
      organizationId: orgId,
      accountHolderName: "Nilgiri Academy",
      accountNumberLast4: "4821",
      bankName: "HDFC Bank",
      ifscCode: "HDFC0001234",
      status: "VERIFIED",
      ...data,
    },
    select: { id: true },
  });
}

/** One paid one-to-one of the expert's, and the organisation's share of it. */
async function earn(
  orgId: string,
  host: SeededHost,
  {
    title = "Mock interview",
    status = "READY" as EarningStatus,
    createdAt = daysFromNow(-3),
    orgShare = 50_000,
  } = {},
) {
  const buyer = await seedUser("USER", "learner");
  const learner = await prisma.learnerProfile.create({
    data: { userId: buyer.userId },
  });
  const plan = await prisma.consultationPlan.create({
    data: {
      title,
      pricePaise: BigInt(500_000),
      expertProfileId: host.expertProfileId,
    },
    select: { id: true },
  });
  const consultation = await prisma.consultation.create({
    data: {
      consultationPlanId: plan.id,
      requestedById: learner.id,
      status: "APPROVED",
      bookingSource: "REQUEST_SUBMITTED",
    },
    select: { id: true },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CONSULTATION", consultationId: consultation.id },
    select: { id: true },
  });
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(500_000),
      originalAmountPaise: BigInt(500_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      hostOrganizationId: orgId,
      appointmentId: appointment.id,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(500_000) }] },
    },
    select: { id: true },
  });
  const row = await prisma.organizationEarnings.create({
    data: {
      organizationId: orgId,
      paymentId: payment.id,
      expertProfileId: host.expertProfileId,
      grossAmountPaise: BigInt(500_000),
      platformFeePaise: BigInt(50_000),
      orgSharePaise: BigInt(orgShare),
      expertSharePaise: BigInt(450_000 - orgShare),
      status,
      createdAt,
    },
    select: { id: true },
  });
  return row.id;
}

describe("preparing, reading and cancelling a payout", () => {
  it("gathers everything ready, however old, says who may decide, and lets it all go again", async () => {
    const org = await hostOrg();
    await bankAccount(org.orgId);
    const host = await seedHost();
    const old = await earn(org.orgId, host, { createdAt: daysFromNow(-95) });
    const recent = await earn(org.orgId, host);
    await earn(org.orgId, host, { status: "PENDING" });
    const finance = await addMember(org.orgId, "BILLING_ADMIN");
    await prisma.user.update({
      where: { id: finance.userId },
      data: { name: "Farah Khan" },
    });

    const ready = await (await getReady(url(), of(org.orgId))).json();
    expect(ready).toMatchObject({
      amountPaise: 100_000,
      bookings: 2,
      paused: false,
      account: { name: "HDFC Bank", last4: "4821", stopped: false },
    });

    // What the page's button sends.
    const made = await postPayout(
      jsonRequest("POST", {
        periodStart: ready.from,
        periodEnd: new Date().toISOString(),
      }),
      of(org.orgId),
    );
    expect(made.status).toBe(201);
    const { payout } = await made.json();
    const earnings = () =>
      prisma.organizationEarnings.findMany({
        where: { id: { in: [old, recent] } },
        select: { status: true, orgPayoutId: true },
      });
    expect(await earnings()).toEqual(
      Array(2).fill({ status: "BATCHED", orgPayoutId: payout.id }),
    );

    const read = async () =>
      (await (await getPayout(url(), one(org.orgId, payout.id))).json()).payout;
    const mine = await read();
    expect(mine).toMatchObject({
      bookings: 2,
      netPayoutPaise: 100_000,
      preparedBy: { you: true },
      approval: { how: "someone-else", names: ["Farah Khan"] },
      canCancel: true,
      accountChanged: false,
      bank: { name: "HDFC Bank", last4: "4821" },
    });
    expect(
      mine.amountPaise + mine.tdsAmountPaise + mine.clawbackRecoveredPaise,
    ).toBe(mine.netPayoutPaise);

    signIn(finance.userId);
    expect(await read()).toMatchObject({
      preparedBy: { you: false },
      approval: { how: "press" },
      canCancel: true,
    });

    const cancelled = await patchPayout(
      jsonRequest("PATCH", { status: "CANCELLED" }),
      one(org.orgId, payout.id),
    );
    expect(cancelled.status).toBe(200);
    expect(await earnings()).toEqual(
      Array(2).fill({ status: "READY", orgPayoutId: null }),
    );
    expect(await read()).toMatchObject({
      status: "CANCELLED",
      bookings: 0,
      approval: null,
      canCancel: false,
    });
    // Nothing stays claimed: the next one gathers the same money.
    expect(await (await getReady(url(), of(org.orgId))).json()).toMatchObject({
      amountPaise: 100_000,
      bookings: 2,
    });
  });

  it("still adds up after a payout that recovered an earlier refund is cancelled", async () => {
    const org = await hostOrg();
    await bankAccount(org.orgId);
    await earn(org.orgId, await seedHost(), { orgShare: 400_000 });
    // An earlier payout's booking was refunded: the organisation owes this back.
    await postLedgerTxn(prisma, {
      idempotencyKey: `${ORG_CLAWBACK_KEY_PREFIX}${randomUUID()}`,
      kind: "ORG_PAYOUT",
      description: "A refund after an earlier payout",
      postings: [
        {
          account: { kind: "ORG_PAYABLE", organizationId: org.orgId },
          direction: "CREDIT",
          amountPaise: 60_000,
        },
        {
          account: { kind: "ORG_RECEIVABLE", organizationId: org.orgId },
          direction: "DEBIT",
          amountPaise: 60_000,
        },
      ],
    });
    const { payout } = await (
      await postPayout(
        jsonRequest("POST", {
          periodStart: daysFromNow(-30).toISOString(),
          periodEnd: new Date().toISOString(),
        }),
        of(org.orgId),
      )
    ).json();
    const read = async () =>
      (await (await getPayout(url(), one(org.orgId, payout.id))).json()).payout;
    const before = await read();
    expect(before.clawbackRecoveredPaise).toBe(60_000);
    expect(
      (
        await patchPayout(
          jsonRequest("PATCH", { status: "CANCELLED" }),
          one(org.orgId, payout.id),
        )
      ).status,
    ).toBe(200);
    // The debt is owed again, and the payout still explains its own amount.
    expect(await clawbackRecoveredPaise(prisma, payout.id)).toBe(0);
    const after = await read();
    expect(after).toMatchObject({
      status: "CANCELLED",
      amountPaise: before.amountPaise,
      clawbackRecoveredPaise: 60_000,
    });
    expect(
      after.amountPaise + after.tdsAmountPaise + after.clawbackRecoveredPaise,
    ).toBe(after.netPayoutPaise);
  });

  it("asks the only approver for the address, and warns when the account changed after", async () => {
    const org = await hostOrg();
    const account = await bankAccount(org.orgId);
    await earn(org.orgId, await seedHost());
    const { payout } = await (
      await postPayout(
        jsonRequest("POST", {
          periodStart: daysFromNow(-30).toISOString(),
          periodEnd: new Date().toISOString(),
        }),
        of(org.orgId),
      )
    ).json();
    const read = async () =>
      (await (await getPayout(url(), one(org.orgId, payout.id))).json()).payout;
    expect(await read()).toMatchObject({ approval: { how: "type-address" } });

    // The stamp a change of bank details leaves: two days from now.
    await prisma.organizationPayoutAccount.update({
      where: { id: account.id },
      data: {
        payoutsAllowedFromAt: new Date(Date.now() + 48 * 3_600_000 + 60_000),
      },
    });
    expect(await read()).toMatchObject({ accountChanged: true, bank: null });
    expect(await (await getReady(url(), of(org.orgId))).json()).toMatchObject({
      account: { waitsUntil: expect.any(String) },
    });
  });

  it.each<[OrgRole, number]>([
    ["MAINTAINER", 200],
    ["MANAGER", 403],
    ["MEMBER", 403],
  ])(
    "a %s who asks gets %i, and never a decision to make",
    async (role, status) => {
      const org = await hostOrg();
      await bankAccount(org.orgId);
      await earn(org.orgId, await seedHost());
      const { payout } = await (
        await postPayout(
          jsonRequest("POST", {
            periodStart: daysFromNow(-30).toISOString(),
            periodEnd: new Date().toISOString(),
          }),
          of(org.orgId),
        )
      ).json();
      signIn((await addMember(org.orgId, role)).userId);
      const res = await getPayout(url(), one(org.orgId, payout.id));
      expect(res.status).toBe(status);
      expect((await getReady(url(), of(org.orgId))).status).toBe(status);
      if (status === 200) {
        expect((await res.json()).payout).toMatchObject({
          approval: null,
          canCancel: false,
        });
      }
      expect(
        (
          await patchPayout(
            jsonRequest("PATCH", { status: "CANCELLED" }),
            one(org.orgId, payout.id),
          )
        ).status,
      ).toBe(403);
    },
  );

  it("answers for its own payouts only", async () => {
    const org = await hostOrg();
    await bankAccount(org.orgId);
    await earn(org.orgId, await seedHost());
    const { payout } = await (
      await postPayout(
        jsonRequest("POST", {
          periodStart: daysFromNow(-30).toISOString(),
          periodEnd: new Date().toISOString(),
        }),
        of(org.orgId),
      )
    ).json();
    const other = await hostOrg();
    expect((await getPayout(url(), one(other.orgId, payout.id))).status).toBe(
      404,
    );
    const rows = await (
      await getEarnings(url(`?payoutId=${payout.id}`), of(other.orgId))
    ).json();
    expect(rows.data).toEqual([]);
  });

  it("filters the list by what a payout means", async () => {
    const org = await hostOrg();
    for (const status of ["APPROVED", "PROCESSING", "REVERSED"] as const) {
      await prisma.organizationPayout.create({
        data: {
          organizationId: org.orgId,
          amountPaise: BigInt(1),
          grossRevenuePaise: BigInt(1),
          platformFeePaise: BigInt(0),
          netPayoutPaise: BigInt(1),
          status,
          paymentGateway: "RAZORPAY",
          periodStart: daysFromNow(-30),
          periodEnd: daysFromNow(-1),
        },
      });
    }
    const statuses = async (state: string) =>
      (
        await (await getPayouts(url(`?state=${state}`), of(org.orgId))).json()
      ).data
        .map((p: { status: string }) => p.status)
        .sort((a: string, b: string) => a.localeCompare(b));
    expect(await statuses("moving")).toEqual(["APPROVED", "PROCESSING"]);
    expect(await statuses("failed")).toEqual(["REVERSED"]);
    expect(await statuses("paid")).toEqual([]);
  });
});

it("pages earnings to the end, each named with its expert and never its buyer", async () => {
  const org = await hostOrg();
  const host = await seedHost();
  await prisma.user.update({
    where: { id: host.userId },
    data: { name: "Meera Iyer" },
  });
  const together = daysFromNow(-1);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    ids.push(await earn(org.orgId, host, { createdAt: together }));
  }
  const page = async (n: number) =>
    (await getEarnings(url(`?limit=2&page=${n}`), of(org.orgId))).json();
  const pages = [await page(1), await page(2), await page(3)];
  expect(pages.map((p) => p.pagination.total)).toEqual([5, 5, 5]);
  const seen = pages.flatMap((p) => p.data.map((e: { id: string }) => e.id));
  expect([...seen].sort((a, b) => a.localeCompare(b))).toEqual(
    [...ids].sort((a, b) => a.localeCompare(b)),
  );
  expect(pages[0].data[0]).toMatchObject({
    title: "Mock interview",
    expertName: "Meera Iyer",
    orgSharePaise: 50_000,
  });
  expect(pages[0].aggregates[0]).toMatchObject({ currency: "INR" });
  const buyers = await prisma.payment.findMany({
    where: { hostOrganizationId: org.orgId },
    select: { userId: true },
  });
  const whole = JSON.stringify(pages);
  expect(buyers).toHaveLength(5);
  for (const { userId } of buyers) expect(whole).not.toContain(userId);
});

describe("what the Stop payouts page is told", () => {
  const change = async (orgId: string) =>
    (await getChange(url(), of(orgId))).json();
  const save = (orgId: string) =>
    putAccount(
      jsonRequest("PUT", {
        accountHolderName: "Nilgiri Academy",
        accountNumber: "000011114821",
        bankName: "HDFC Bank",
        ifscCode: "HDFC0001234",
      }),
      of(orgId),
    );

  it("names who made the account on screen, and only an owner is told", async () => {
    const org = await hostOrg();
    const second = await addMember(org.orgId, "OWNER");
    await prisma.user.update({
      where: { id: second.userId },
      data: { name: "Ananya Rao" },
    });
    expect((await save(org.orgId)).status).toBe(200);
    signIn(second.userId);
    // The same last four digits, so only the version tells the two apart.
    expect((await save(org.orgId)).status).toBe(200);
    expect(await change(org.orgId)).toMatchObject({
      organizationName: "Nilgiri Academy",
      account: {
        last4: "4821",
        changedAt: expect.any(String),
        changedBy: "Ananya Rao",
        stopped: false,
      },
    });

    // Changed again by something that left no row: nobody is named.
    await prisma.organizationPayoutAccount.update({
      where: { organizationId: org.orgId },
      data: { version: { increment: 1 } },
    });
    expect((await change(org.orgId)).account).toMatchObject({
      changedAt: null,
      changedBy: null,
    });
    signIn((await addMember(org.orgId, "BILLING_ADMIN")).userId);
    expect((await getChange(url(), of(org.orgId))).status).toBe(403);
  });

  it("says money is with the bank only when the gateway has said so", async () => {
    const org = await hostOrg();
    await bankAccount(org.orgId);
    const payout = (
      amount: number,
      data: Pick<Prisma.OrganizationPayoutUncheckedCreateInput, "status"> &
        Partial<Prisma.OrganizationPayoutUncheckedCreateInput>,
    ) =>
      prisma.organizationPayout.create({
        data: {
          organizationId: org.orgId,
          amountPaise: BigInt(amount),
          grossRevenuePaise: BigInt(amount),
          platformFeePaise: BigInt(0),
          netPayoutPaise: BigInt(amount),
          paymentGateway: "RAZORPAY",
          periodStart: daysFromNow(-30),
          periodEnd: daysFromNow(-1),
          ...data,
        },
      });
    const sending = {
      status: "PROCESSING",
      tdsDeductedAt: daysFromNow(-1),
    } as const;
    await payout(1, { status: "PENDING" });
    await payout(20, { status: "APPROVED" });
    // Claimed, and nothing of it sent.
    await payout(300, { status: "PROCESSING" });
    // A request that started, one the gateway holds, and one it has yet to send on.
    await payout(4_000, { ...sending, sendStartedAt: daysFromNow(-1) });
    await payout(50_000, { ...sending, gatewayPayoutId: randomUUID() });
    await payout(600_000, { ...sending, gatewayStatus: "QUEUED" });
    await payout(7_000_000, { ...sending, gatewayStatus: "PROCESSING" });
    await payout(80_000_000, { status: "COMPLETED" });
    expect(await change(org.orgId)).toMatchObject({
      waitingPaise: 321,
      maybeSentPaise: 654_000,
      withBankPaise: 7_000_000,
    });
  });
});

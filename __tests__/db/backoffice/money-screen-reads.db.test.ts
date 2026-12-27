/**
 * What the money and health screens read, through the routes themselves on
 * real Postgres: why a payout waits, what a decider sees that staff do not,
 * the organisation payouts only we can let go, what a person must look at on a
 * bank account, and how many people an outage would reach.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { z } from "zod";

const mockViewer = vi.hoisted(() => ({ id: "", role: "ADMIN" }));
vi.mock("@/lib/auth-helpers", async (original) => ({
  ...(await original<typeof import("@/lib/auth-helpers")>()),
  requireBackofficeSurface: async () => ({
    session: { user: mockViewer, session: { createdAt: new Date() } },
  }),
}));

import { GET as disputesGet } from "@/app/api/admin/disputes/route";
import { GET as earningsGet } from "@/app/api/admin/earnings/route";
import { GET as reachGet } from "@/app/api/admin/incidents/affected/route";
import { GET as orgPayoutsGet } from "@/app/api/admin/org-payouts/route";
import { GET as nameChecksGet } from "@/app/api/admin/payout-accounts/name-checks/route";
import { GET as frozenGet } from "@/app/api/admin/payout-accounts/unfreeze/route";
import { POST as bypass } from "@/app/api/admin/payout-controls/payouts/[payoutId]/bypass-daily-caps/route";
import { GET as controlsGet } from "@/app/api/admin/payout-controls/route";
import { GET as payoutGet } from "@/app/api/admin/payouts/[id]/route";
import { GET as payoutsGet } from "@/app/api/admin/payouts/route";
import {
  disputeListPageSchema,
  earningListPageSchema,
  orgPayoutListPageSchema,
  payoutListPageSchema,
} from "@/lib/backoffice/money-list-schemas";
import { payoutDetailSchema } from "@/lib/backoffice/payout-detail-schema";
import prisma from "@/lib/prisma";
import {
  frozenPayeesSchema,
  nameChecksSchema,
} from "@/schemas/backoffice/payout-accounts";
import { payoutControlsViewSchema } from "@/schemas/payout-controls";

import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
  type SeededHost,
} from "../booking/harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { incidentOver } from "../booking/harness-incident";
import { seedReadyEarning } from "../booking/harness-payout-failures";
import { seedCompletedPayout } from "../booking/harness-payouts";
import { seedSponsorOrg } from "../enterprise/harness-sponsor";
import { post } from "../harness-operator";
import { seedCase, seedUser } from "../seed";

afterAll(() => prisma.$disconnect());

const DAY_MS = 24 * HOUR_MS;
const as = (role: "ADMIN" | "STAFF") => {
  mockViewer.role = role;
};
const url = (query = "") => new NextRequest(`http://localhost/x${query}`);
/** A route's 200 body, parsed by the schema its screen uses. */
async function read<S extends z.ZodTypeAny>(
  answer: Response | Promise<Response>,
  schema: S,
): Promise<z.infer<S>> {
  const res = await answer;
  expect(res.status).toBe(200);
  return schema.parse(await res.json());
}
const payoutPage = (id: string) =>
  payoutGet(url(), { params: Promise.resolve({ id }) });

/** A default account the bank has named, for this expert. */
const account = (host: SeededHost, data: object = {}) =>
  prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      bankName: "HDFC Bank",
      accountNumberLast4: "4417",
      bankRegisteredName: "R KAPOOR",
      isVerified: true,
      nameCheck: "MATCHED",
      isDefault: true,
      ...data,
    },
    select: { id: true },
  });
const payout = (host: SeededHost, data: object = {}) =>
  prisma.expertPayout.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      amountPaise: BigInt(940_000),
      status: "PENDING",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      ...data,
    },
    select: { id: true },
  });

describe("payouts to experts", () => {
  it("carry why each waits and whether the expert is paused, and list apart the ones with no answer", async () => {
    const host = await seedHost();
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { payoutsPausedAt: new Date() },
    });
    const waiting = await payout(host, {
      holdGates: ["FIRST_PAYOUT", "ABOVE_AUTO_LIMIT"],
    });
    const parked = await payout(host, {
      status: "PROCESSING",
      sendStartedAt: new Date(),
      needsReconciliationAt: new Date(),
    });
    const sending = await payout(host, {
      status: "PROCESSING",
      sendStartedAt: new Date(),
    });

    const awaiting = await read(
      payoutsGet(url("?group=awaiting&limit=200")),
      payoutListPageSchema,
    );
    const row = awaiting.payouts.find((p) => p.id === waiting.id);
    expect(row).toMatchObject({
      holdGates: ["FIRST_PAYOUT", "ABOVE_AUTO_LIMIT"],
      expertPausedAt: expect.any(String),
    });
    const stuck = await read(
      payoutsGet(url("?needsReconciliation=1&limit=200")),
      payoutListPageSchema,
    );
    const ids = stuck.payouts.map((p) => p.id);
    expect(ids).toContain(parked.id);
    expect(ids).not.toContain(sending.id);
    expect(ids).not.toContain(waiting.id);
  });

  it("show one in full: the names only to whoever decides, and no final sum before tax is worked out", async () => {
    const host = await seedHost();
    const buyer = await seedUser("USER", "learner");
    const { id: accountId } = await account(host);
    await seedCompletedPayout(host.expertProfileId, 300_000);
    const { id } = await payout(host, {
      payoutAccountId: accountId,
      holdGates: ["THREE_TIMES_LARGEST"],
    });
    const earned = await seedReadyEarning(
      host.expertProfileId,
      buyer.userId,
      1_000_000,
    );
    await prisma.expertEarnings.update({
      where: { id: earned.id },
      data: {
        payoutId: id,
        status: "BATCHED",
        refundedSharePaise: BigInt(60_000),
      },
    });

    as("STAFF");
    const forStaff = await read(payoutPage(id), payoutDetailSchema);
    expect(forStaff.names).toBeNull();
    expect(JSON.stringify(forStaff)).not.toContain("R KAPOOR");

    as("ADMIN");
    const forAdmin = await read(payoutPage(id), payoutDetailSchema);
    expect(forAdmin).toMatchObject({
      status: "PENDING",
      amountPaise: 940_000,
      sentPaise: null,
      names: { atBank: "R KAPOOR", onPan: null },
      account: { bankName: "HDFC Bank", last4: "4417", frozenAt: null },
      expert: { paidBefore: 1, largestBeforePaise: 300_000 },
      earningsTotal: 1,
    });
    // What the expert keeps of it, after the part that was refunded.
    expect(forAdmin.earnings).toMatchObject([{ netPaise: 940_000 }]);

    await prisma.expertPayout.update({
      where: { id },
      data: {
        tdsDeductedAt: new Date(),
        tdsAmountPaise: BigInt(9_400),
        netAmountPaise: BigInt(930_600),
      },
    });
    expect(await read(payoutPage(id), payoutDetailSchema)).toMatchObject({
      tdsPaise: 9_400,
      sentPaise: 930_600,
    });
  });

  it("say which of the day's limits an approved one waits for, until an admin lets it over", async () => {
    const host = await seedHost();
    const { id: adminId } = mockViewer;
    mockViewer.id = (await seedUser("ADMIN")).userId;
    await prisma.platformPayoutConfig.deleteMany();
    const day = { tdsDeductedAt: new Date() };
    await payout(host, {
      ...day,
      status: "COMPLETED",
      amountPaise: BigInt(700_000),
    });
    const { id } = await payout(host, {
      status: "APPROVED",
      amountPaise: BigInt(400_000),
    });
    const pending = await payout(host, { amountPaise: BigInt(400_000) });

    // With no row stored the starting limits apply: ₹10,000 to one expert in a day.
    const expertCap = {
      cap: "EXPERT_DAILY_CAP",
      limitPaise: 1_000_000,
      sentTodayPaise: 700_000,
    };
    const waiting = await read(payoutPage(id), payoutDetailSchema);
    expect(waiting.dailyCaps).toContainEqual(expertCap);
    expect(
      (await read(payoutPage(pending.id), payoutDetailSchema)).dailyCaps,
    ).toEqual([]);

    const res = await bypass(post({}), {
      params: Promise.resolve({ payoutId: id }),
    });
    expect(res.status).toBe(200);
    const over = await read(payoutPage(id), payoutDetailSchema);
    expect(over).toMatchObject({
      dailyCaps: [],
      dailyCapBypassedAt: expect.any(String),
      dailyCapBypassedBy: "Database tier admin",
    });
    mockViewer.id = adminId;
  });

  it("answer 404 for a number that names no payout", async () => {
    expect((await payoutPage(randomUUID())).status).toBe(404);
    expect((await payoutPage("not-an-id")).status).toBe(404);
  });
});

it("held pay says what holds it now, and what an admin typed only to whoever decides", async () => {
  const host = await seedHost();
  const buyer = await seedUser("USER", "learner");
  const held = await seedReadyEarning(
    host.expertProfileId,
    buyer.userId,
    240_000,
  );
  await prisma.expertEarnings.update({
    where: { id: held.id },
    data: { status: "HELD" },
  });
  await prisma.earningsHold.createMany({
    data: [
      {
        expertEarningsId: held.id,
        reason: "OPERATOR",
        sourceRef: randomUUID(),
        note: "asked for the recording",
      },
      {
        expertEarningsId: held.id,
        reason: "DISPUTE",
        sourceRef: randomUUID(),
        releasedAt: new Date(),
      },
    ],
  });
  const query = `?expertProfileId=${host.expertProfileId}`;
  as("ADMIN");
  const admin = await read(earningsGet(url(query)), earningListPageSchema);
  expect(admin.earnings[0].holds).toMatchObject([
    { reason: "OPERATOR", note: "asked for the recording" },
  ]);
  as("STAFF");
  const staff = await read(earningsGet(url(query)), earningListPageSchema);
  expect(staff.earnings[0].holds).toMatchObject([
    { reason: "OPERATOR", note: null },
  ]);
});

describe("payouts to organisations", () => {
  const orgPayout = async (orgId: string, rupees: number, data: object = {}) =>
    prisma.organizationPayout.create({
      data: {
        organizationId: orgId,
        amountPaise: BigInt(rupees * 100),
        grossRevenuePaise: BigInt(rupees * 100),
        platformFeePaise: BigInt(0),
        netPayoutPaise: BigInt(rupees * 100),
        status: "PENDING",
        paymentGateway: "RAZORPAY",
        periodStart: new Date(Date.now() - 30 * DAY_MS),
        periodEnd: new Date(Date.now() - DAY_MS),
        ...data,
      },
      select: { id: true },
    });

  it("list the ones only we can let go, with what has already gone out counted in the reason", async () => {
    as("ADMIN");
    const { orgId } = await seedSponsorOrg();
    // On its way, so it counts towards what the organisation takes.
    await orgPayout(orgId, 40_000, {
      status: "APPROVED",
      approvedAt: new Date(),
    });
    const forUs = await orgPayout(orgId, 30_000, {
      platformApprovalRequiredAt: new Date(),
    });
    const forThem = await orgPayout(orgId, 1_000);

    const page = await read(
      orgPayoutsGet(url(`?waitingFor=us&orgId=${orgId}`)),
      orgPayoutListPageSchema,
    );
    expect(page.payouts.map((p) => p.id)).toEqual([forUs.id]);
    expect(page.payouts[0].platformReview).toEqual({
      why: "amount",
      recentPaise: 4_000_000,
    });
    expect(page.pagination.total).toBe(1);

    const all = await read(
      orgPayoutsGet(url(`?orgId=${orgId}`)),
      orgPayoutListPageSchema,
    );
    // One the organisation has not approved yet has no reason of ours.
    expect(
      all.payouts.find((p) => p.id === forThem.id)?.platformReview,
    ).toBeNull();
  });

  it("say no rule applies any more once it is under the limit again", async () => {
    const { orgId } = await seedSponsorOrg();
    await orgPayout(orgId, 1_000, { platformApprovalRequiredAt: new Date() });
    const page = await read(
      orgPayoutsGet(url(`?waitingFor=us&orgId=${orgId}`)),
      orgPayoutListPageSchema,
    );
    expect(page.payouts[0].platformReview).toBeNull();
  });
});

it("the limits page names who paused an expert and why, to whoever may read the log", async () => {
  const host = await seedHost();
  const admin = await seedUser("ADMIN");
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { payoutsPausedAt: new Date() },
  });
  for (const reason of ["an older pause", "checking a report"])
    await prisma.opsActionLog.create({
      data: {
        actorUserId: admin.userId,
        actorRole: "ADMIN",
        surface: "payouts.manage",
        action: "payouts.expertPause",
        targetKind: "ExpertProfile",
        targetId: host.expertProfileId,
        reason,
      },
    });
  const pausedRow = async () => {
    const view = await read(controlsGet(), payoutControlsViewSchema);
    return view.pausedExperts.find(
      (p) => p.expertProfileId === host.expertProfileId,
    );
  };
  as("ADMIN");
  expect(await pausedRow()).toMatchObject({
    userId: host.userId,
    reason: "checking a report",
    pausedBy: expect.any(String),
  });
  as("STAFF");
  expect(await pausedRow()).toMatchObject({ reason: null, pausedBy: null });
});

describe("bank accounts a person has to look at", () => {
  it("count the ones with no answer, and offer only the expert's own finished files", async () => {
    as("ADMIN");
    const host = await seedHost();
    const supportCase = await seedCase(host.userId);
    const { userId: colleague } = await seedUser("STAFF");
    const { id } = await account(host, {
      isVerified: false,
      nameCheck: "NEEDS_REVIEW",
      nameMatchScore: 71,
      nameEvidenceCaseId: supportCase.id,
    });
    const file = (originalName: string, uploadedById: string, data = {}) => ({
      caseId: supportCase.id,
      uploadedById,
      originalName,
      mimeType: "application/pdf",
      fileSize: 10,
      storagePath: `dbtier/${randomUUID()}`,
      completedAt: new Date(),
      ...data,
    });
    await prisma.supportCaseAttachment.createMany({
      data: [
        file("cheque.pdf", host.userId),
        file("ours.pdf", colleague),
        file("half.pdf", host.userId, { completedAt: null }),
      ],
    });
    const page = await read(nameChecksGet(url("?limit=100")), nameChecksSchema);
    const row = page.accounts.find((a) => a.id === id);
    expect(row).toMatchObject({
      nameMatchScore: 71,
      panConfirmed: false,
      provenClose: false,
      rupeeProven: false,
    });
    expect(row?.documents.map((d) => d.originalName)).toEqual(["cheque.pdf"]);
    expect(page.waiting).toBeLessThanOrEqual(page.total);
    expect(page.waiting).toBeGreaterThan(0);
  });

  it("name each frozen payee once, with the payout the bank sent back", async () => {
    const host = await seedHost();
    const frozen = { payoutsFrozenAt: new Date() };
    await account(host, frozen);
    await account(host, { ...frozen, isDefault: false });
    await payout(host, {
      status: "REVERSED",
      processedAt: new Date(Date.now() - DAY_MS),
      failedAt: new Date(),
      failureReason: "Account closed",
    });
    const { payees } = await read(frozenGet(), frozenPayeesSchema);
    expect(payees.filter((p) => p.payeeId === host.expertProfileId)).toEqual([
      expect.objectContaining({
        payee: "EXPERT",
        userId: host.userId,
        returnedPaise: 940_000,
      }),
    ]);

    // Frozen again later by the expert: the old return is not why.
    await prisma.payoutAccount.updateMany({
      where: { expertProfileId: host.expertProfileId },
      data: { payoutsFrozenAt: new Date(Date.now() + HOUR_MS) },
    });
    const again = await read(frozenGet(), frozenPayeesSchema);
    expect(
      again.payees.find((p) => p.payeeId === host.expertProfileId)
        ?.returnedPaise,
    ).toBeNull();
  });
});

it("a dispute says who has it and when our evidence went", async () => {
  as("ADMIN");
  const buyer = await seedUser("USER", "learner");
  const admin = await seedUser("ADMIN");
  const host = await seedHost();
  const { paymentId } = await seedReadyEarning(
    host.expertProfileId,
    buyer.userId,
    100_000,
  );
  const disputeId = `disp_dbtier${randomUUID().replaceAll("-", "")}`;
  await prisma.dispute.create({
    data: {
      paymentId,
      amountPaise: BigInt(50_000),
      reason: "fraudulent",
      status: "UNDER_REVIEW",
      disputeId,
      paymentGateway: "RAZORPAY",
      assignedToUserId: admin.userId,
      evidenceSubmittedAt: new Date("2026-12-01T00:00:00Z"),
    },
  });
  const page = await read(
    disputesGet(url(`?search=${disputeId}`)),
    disputeListPageSchema,
  );
  expect(page.disputes).toMatchObject([
    {
      disputeId,
      assignedTo: { id: admin.userId },
      evidenceSubmittedAt: "2026-12-01T00:00:00.000Z",
    },
  ]);
});

describe("what an outage would reach", () => {
  const iso = (at: number) => encodeURIComponent(new Date(at).toISOString());

  it("counts the live sessions in the window and the people booked on them, and changes nothing", async () => {
    as("ADMIN");
    // A window of its own, two days back, on the hour no other fixture uses.
    const start = futureAt(-2, 3, 17).getTime();
    const window = {
      startsAt: new Date(start),
      endsAt: new Date(start + HOUR_MS),
    };
    const count = async () => {
      const res = await reachGet(
        url(`?startsAt=${iso(start)}&endsAt=${iso(start + HOUR_MS)}`),
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { sessions: number; learners: number };
    };
    const declared = await prisma.platformIncident.count();
    const before = await count();
    const learner = await seedLearner();
    for (const status of ["CONFIRMED", "CONFIRMED", "CANCELLED"] as const)
      await seedOneToOne("consultation", await seedHost(), learner, window, {
        status: status === "CANCELLED" ? "CANCELLED" : "APPROVED",
        isTentative: false,
        completionStatus: status === "CANCELLED" ? "CANCELLED" : "SCHEDULED",
      });
    const after = await count();
    expect(after.sessions - before.sessions).toBe(2);
    // One person booked on both is one person.
    expect(after.learners - before.learners).toBe(1);
    expect(await prisma.platformIncident.count()).toBe(declared);
  });

  it("leaves out a session another outage already put right, and a class learner whose seat starts later", async () => {
    as("ADMIN");
    const host = await seedHost();
    const shape = { price: 10_000, sessions: 3, delivered: 2 };
    const cls = await seedClassUnderWay(host, shape);
    const whole = await seatClassBuyer(cls, shape);
    const late = await seatClassBuyer(cls, shape);
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: cls.appointmentId, userId: late.userId },
      data: { sessionsPurchased: 1, sessionsSold: [3] },
    });
    // The second session, moved into the last days so that the door takes its window.
    const start = futureAt(-3, 3, 41).getTime();
    const [, session] = cls.occurrenceIds;
    await prisma.appointmentOccurrence.update({
      where: { id: session },
      data: { startsAt: new Date(start), endsAt: new Date(start + HOUR_MS) },
    });
    const counts = async () => {
      const res = await reachGet(
        url(`?startsAt=${iso(start)}&endsAt=${iso(start + HOUR_MS)}`),
      );
      return (await res.json()) as { sessions: number; learners: number };
    };
    const held = await counts();

    const admin = await seedUser("ADMIN");
    const incident = await incidentOver(new Date(start), admin.userId);
    await prisma.incidentRemedy.create({
      data: {
        incidentId: incident.id,
        occurrenceId: session,
        userId: whole.userId,
        paymentId: whole.paymentId,
        kind: "CLASS_EXISTING",
        dueAt: new Date(),
      },
    });
    const left = await counts();
    // The one who bought from the third session on was never counted.
    expect(held.learners - left.learners).toBe(1);
    expect(held.sessions - left.sessions).toBe(1);
  });

  it.each([
    ["is not over yet", -HOUR_MS, HOUR_MS],
    ["ends before it starts", -HOUR_MS, -2 * HOUR_MS],
    ["is older than the door takes", -30 * DAY_MS, -30 * DAY_MS + HOUR_MS],
  ])("refuses a window that %s", async (_why, from, to) => {
    const now = Date.now();
    const res = await reachGet(
      url(`?startsAt=${iso(now + from)}&endsAt=${iso(now + to)}`),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_WINDOW" });
  });
});

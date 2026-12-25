/** Retention never deletes state a reader still needs; real Postgres, disposable CI database only. */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { isWalletFrozen } from "../../lib/payments/wallet-freeze";
import { pruneSystemEvents } from "../../lib/observability/system-event-retention";
import { pruneAuditLogs } from "../../scripts/cleanup/prune-audit-logs";
import { pruneSystemJobExecutions } from "../../scripts/cleanup/prune-system-job-executions";
import { seedLearner, seedHost, seedOneToOne } from "./booking/harness";

const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

it("keeps a wallet frozen 401 days ago frozen after the event prune", async () => {
  const accountId = randomUUID();
  const correlationId = `wallet-freeze:${accountId}`;
  const event = (category: string, days: number) =>
    prisma.systemEvent.create({
      data: {
        category,
        message: "Database tier freeze history",
        correlationId,
        createdAt: daysAgo(days),
      },
    });
  const superseded = await event("WALLET_FREEZE", 450);
  await event("WALLET_UNFREEZE", 440);
  const latest = await event("WALLET_FREEZE", 401);
  const noise = await prisma.systemEvent.create({
    data: { category: "CRON", message: "aged", createdAt: daysAgo(401) },
  });

  await pruneSystemEvents({ limit: 500 });

  expect(await isWalletFrozen(prisma, accountId)).toBe(true);
  const left = await prisma.systemEvent.findMany({
    where: { id: { in: [superseded.id, latest.id, noise.id] } },
    select: { id: true },
  });
  expect(left.map((row) => row.id)).toEqual([latest.id]);
});

it("keeps a capture parked 401 days ago listed for an operator after the event prune", async () => {
  const correlationId = `unapplied-capture:pay_${randomUUID().slice(0, 14)}`;
  const finding = await prisma.systemEvent.create({
    data: {
      category: "PAYMENT",
      severity: "ERROR",
      message: "Database tier parked capture",
      correlationId,
      context: { reason: "NO_MATCHING_ORDER", paymentId: null },
      createdAt: daysAgo(401),
    },
  });

  await pruneSystemEvents({ limit: 500 });

  expect(
    await prisma.systemEvent.findUnique({ where: { id: finding.id } }),
  ).not.toBeNull();
});

it("keeps what a plan's cancel priced 401 days ago, which an outage found later is paid against", async () => {
  const quote = await prisma.systemEvent.create({
    data: {
      category: "BOOKING",
      message: "Database tier plan cancel",
      correlationId: `plan-cancel-quote:${randomUUID()}`,
      createdAt: daysAgo(401),
    },
  });

  await pruneSystemEvents({ limit: 500 });

  expect(
    await prisma.systemEvent.findUnique({ where: { id: quote.id } }),
  ).not.toBeNull();
});

it("keeps a row-failure report Sentry never accepted, however old, and prunes a sent one", async () => {
  const key = randomUUID();
  const finding = (category: string) =>
    prisma.systemEvent.create({
      data: {
        category,
        severity: "WARN",
        message: "Database tier row failure",
        correlationId: `standing:retry-auto-refunds:row-failure:${key}-${category}`,
        context: { rowId: "pay-1", kind: "hold failed", error: "hold failed" },
        createdAt: daysAgo(401),
      },
    });
  const pending = await finding("STANDING_FINDING_PENDING");
  const sent = await finding("STANDING_FINDING");

  await pruneSystemEvents({ limit: 500 });

  const left = await prisma.systemEvent.findMany({
    where: { id: { in: [pending.id, sent.id] } },
    select: { id: true },
  });
  expect(left.map((row) => row.id)).toEqual([pending.id]);
});

it("prunes a terminal booking's history after three years but never a live one's", async () => {
  const host = await seedHost();
  const learner = await seedLearner();
  const longAgo = daysAgo(4 * 365);
  const window = {
    startsAt: longAgo,
    endsAt: new Date(longAgo.getTime() + 3_600_000),
  };
  const live = await seedOneToOne("consultation", host, learner, window, {
    status: "PENDING",
    isTentative: false,
  });
  // The overlap constraint covers COMPLETED rows too, so the terminal booking gets its own hour.
  const doneWindow = {
    startsAt: new Date(window.startsAt.getTime() + DAY),
    endsAt: new Date(window.endsAt.getTime() + DAY),
  };
  const done = await seedOneToOne("consultation", host, learner, doneWindow, {
    status: "COMPLETED",
    isTentative: false,
    completionStatus: "COMPLETED",
  });
  for (const booking of [live, done]) {
    await prisma.$executeRaw`UPDATE "Consultation" SET "updatedAt" = ${longAgo} WHERE "id" = ${booking.consultationId}`;
    await prisma.$executeRaw`UPDATE "Appointment" SET "updatedAt" = ${longAgo} WHERE "id" = ${booking.appointmentId}`;
  }
  const history = (booking: typeof live) =>
    prisma.bookingStatusHistory.create({
      data: {
        appointmentId: booking.appointmentId,
        entity: "CONSULTATION",
        entityId: booking.consultationId ?? "",
        fromStatus: "SCHEDULED",
        toStatus: "PENDING",
        createdAt: longAgo,
      },
    });
  const liveOrigin = await history(live);
  const doneRow = await history(done);

  await pruneAuditLogs({ limit: 500 });

  const left = await prisma.bookingStatusHistory.findMany({
    where: { id: { in: [liveOrigin.id, doneRow.id] } },
    select: { id: true },
  });
  expect(left.map((row) => row.id)).toEqual([liveOrigin.id]);
});

it("prunes an expired proposal before the log it executed, and keeps a log a retained proposal names", async () => {
  const nineYears = 9 * 365;
  const log = () =>
    prisma.opsActionLog.create({
      data: {
        actorRole: "ADMIN",
        surface: "refunds.manage",
        action: "refund.issue",
        targetKind: "Payment",
        targetId: randomUUID(),
        reason: "Database tier proposal",
        createdAt: daysAgo(nineYears),
      },
    });
  const proposal = (days: number, executedOpsActionLogId: string) =>
    prisma.opsActionProposal.create({
      data: {
        action: "refund.issue",
        surface: "refunds.manage",
        targetKind: "Payment",
        targetId: randomUUID(),
        requestBody: {},
        routeParams: {},
        reason: "Database tier proposal",
        status: "EXECUTED",
        expiresAt: daysAgo(days - 1),
        executedOpsActionLogId,
        createdAt: daysAgo(days),
      },
    });
  const expiredLog = await log();
  const expired = await proposal(nineYears + 1, expiredLog.id);
  const keptLog = await log();
  const kept = await proposal(30, keptLog.id);

  const result = await pruneAuditLogs({ limit: 500 });

  expect(result.errors.filter((e) => e.startsWith("ops action"))).toEqual([]);
  const logs = await prisma.opsActionLog.findMany({
    where: { id: { in: [expiredLog.id, keptLog.id] } },
    select: { id: true },
  });
  expect(logs.map((row) => row.id)).toEqual([keptLog.id]);
  const proposals = await prisma.opsActionProposal.findMany({
    where: { id: { in: [expired.id, kept.id] } },
    select: { id: true },
  });
  expect(proposals.map((row) => row.id)).toEqual([kept.id]);
});

it("prunes only plain old no-op runs, keeping checkpoint, idle, target-list, admin and newest runs", async () => {
  const jobName = `retention-noop-${randomUUID()}`;
  const run = (
    days: number,
    extra: {
      result?: object;
      trigger?: "CRON" | "ADMIN";
      triggeredByUserId?: string;
    } = {},
  ) =>
    prisma.systemJobExecution.create({
      data: {
        jobId: jobName,
        jobName,
        status: "COMPLETED",
        startedAt: daysAgo(days),
        endedAt: daysAgo(days),
        itemsProcessed: 0,
        errorCount: 0,
        trigger: "CRON",
        ...extra,
      },
    });
  const plain = await run(20, { result: { reason: "plain" } });
  const checkpoint = await run(19, { result: { checkpoint: { cursor: "c" } } });
  const idle = await run(18, { result: { idle: ["some-target"] } });
  const listing = await run(17.5, { result: { targets: ["some-target"] } });
  const admin = await run(17, {
    trigger: "ADMIN",
    triggeredByUserId: "0193b2c4-0000-7000-8000-0000000000aa",
  });
  const newest = await run(16);

  await pruneSystemJobExecutions({ limit: 500 });

  const left = await prisma.systemJobExecution.findMany({
    where: { jobName },
    orderBy: { startedAt: "asc" },
    select: { id: true },
  });
  expect(left.map((row) => row.id)).toEqual([
    checkpoint.id,
    idle.id,
    listing.id,
    admin.id,
    newest.id,
  ]);
  expect(left.map((row) => row.id)).not.toContain(plain.id);
});

it("keeps a refund left to a person 401 days ago until someone answers it, then prunes it", async () => {
  const paymentId = randomUUID();
  const row = (correlationId: string) =>
    prisma.systemEvent.create({
      data: {
        category: "PAYMENT",
        severity: "WARN",
        message: "Database tier refund left to a person",
        correlationId,
        context: { paymentId },
        createdAt: daysAgo(401),
      },
    });
  const openSeat = await row(`seat-share-unrecorded:${paymentId}`);
  const openClassEnd = await row(
    `class-end-unrecorded:${randomUUID()}:pay:${paymentId}`,
  );
  const answered = await row(`seat-share-unrecorded:${randomUUID()}`);
  // "Nothing owed" names the row by its id; its own age does not matter to the row.
  await prisma.systemEvent.create({
    data: {
      category: "PAYMENT",
      message: "Database tier nothing owed",
      correlationId: `unrecorded-share-closed:${answered.id}`,
      createdAt: daysAgo(10),
    },
  });

  await pruneSystemEvents({ limit: 500 });

  const left = await prisma.systemEvent.findMany({
    where: { id: { in: [openSeat.id, openClassEnd.id, answered.id] } },
    select: { id: true },
  });
  expect(left.map((r) => r.id).sort()).toEqual(
    [openSeat.id, openClassEnd.id].sort(),
  );
});

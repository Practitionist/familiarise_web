/**
 * The relay's quota hold against real Postgres: the held row keeps its
 * attempts, one statement defers every other due non-credential row to the
 * reset, the idle probe sleeps until then even with a campaign due, and held
 * mail goes out after it.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

import prisma from "../../lib/prisma";
import {
  hasEmailRetryWork,
  runEmailRetryTick,
  type FailedEmailStore,
  type RelaySender,
  type RetryWorkReader,
} from "../../jobs/email/retry-failed-emails";
import { emailReplayRefusal } from "../../lib/email/replay-policy";

const NOW = new Date("2026-12-18T10:00:00Z");
const RESET = new Date("2026-12-19T00:00:00Z");
const MINUTE = 60_000;

/** The relay's reads and writes, limited to one test's recipients. */
function scoped(domain: string) {
  const scope = (where: Prisma.EmailOutboxWhereInput | undefined) => ({
    AND: [where ?? {}, { recipient: { endsWith: domain } }],
  });
  const store: FailedEmailStore = {
    user: prisma.user,
    emailSuppression: prisma.emailSuppression,
    emailOutbox: {
      findMany: (args) =>
        prisma.emailOutbox.findMany({ ...args, where: scope(args.where) }),
      updateMany: (args) =>
        prisma.emailOutbox.updateMany({ ...args, where: scope(args.where) }),
    },
    emailBatchOutbox: {
      findMany: async () => [],
      updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
    },
  };
  const probeDb: RetryWorkReader = {
    emailOutbox: {
      findFirst: (args) =>
        prisma.emailOutbox.findFirst({ ...args, where: scope(args.where) }),
    },
    emailBatchOutbox: { findFirst: async () => null },
    // A newsletter campaign is due throughout: held mail must still put the probe to sleep.
    campaign: { findFirst: async () => ({ id: "due-campaign" }) },
  };
  const probe = (at: Date) => hasEmailRetryWork(probeDb, at, () => false);
  return { store, probe };
}

async function seed(
  domain: string,
  rows: Array<{
    name: string;
    emailType: string;
    entityRef: string;
    dueMinutesAgo: number;
    status?: "PENDING" | "RETRY";
    attempts?: number;
  }>,
): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const row of rows) {
    const created = await prisma.emailOutbox.create({
      data: {
        recipient: `${row.name}@${domain}`,
        subject: row.name,
        htmlBody: "<p>hi</p>",
        emailType: row.emailType,
        entityRef: row.entityRef,
        status: row.status ?? "PENDING",
        attempts: row.attempts ?? 0,
        nextRetryAt: new Date(NOW.getTime() - row.dueMinutesAgo * MINUTE),
      },
      select: { id: true },
    });
    ids[row.name] = created.id;
  }
  return ids;
}

const refused = (name: string, statusCode = 429) => ({
  data: null,
  error: { name, statusCode, message: `${name} refused` },
  headers: null,
});
const accepted = {
  data: { id: `re-${randomUUID()}` },
  error: null,
  headers: null,
};

function sender(send: RelaySender["emails"]["send"]): RelaySender {
  return { emails: { send }, batch: { send: jest.fn() } };
}

const read = (id: string) =>
  prisma.emailOutbox.findUniqueOrThrow({
    where: { id },
    select: {
      status: true,
      attempts: true,
      nextRetryAt: true,
      lastError: true,
      firstAttemptAt: true,
      recipient: true,
      emailType: true,
      resendId: true,
      sentAt: true,
    },
  });

describe("relay quota hold", () => {
  it("holds the refused row without an attempt and defers only due non-credential rows", async () => {
    const domain = `quota-${randomUUID()}.test`;
    const ids = await seed(domain, [
      {
        name: "orgbooking",
        emailType: "APPOINTMENT_BOOKED",
        entityRef: `appointment:${randomUUID()}`,
        dueMinutesAgo: 30,
        status: "RETRY",
        attempts: 2,
      },
      {
        name: "copresenter",
        emailType: "collaborator_accepted",
        entityRef: `collaborator:${randomUUID()}:accepted`,
        dueMinutesAgo: 20,
      },
      {
        name: "credential",
        emailType: "PASSWORD_RESET",
        entityRef: `user:${randomUUID()}`,
        dueMinutesAgo: 10,
      },
      {
        name: "later",
        emailType: "PAYMENT_SUCCESS",
        entityRef: `payment:${randomUUID()}`,
        dueMinutesAgo: -120,
        status: "RETRY",
      },
    ]);
    const { store } = scoped(domain);
    const send = jest.fn().mockResolvedValue(refused("daily_quota_exceeded"));

    const result = await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => NOW.getTime(),
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(result.held).toBe(2);
    expect(await read(ids.orgbooking)).toMatchObject({
      status: "RETRY",
      attempts: 2,
      nextRetryAt: RESET,
      firstAttemptAt: null,
      lastError: "quota:daily_quota_exceeded: daily_quota_exceeded refused",
    });
    expect(await read(ids.copresenter)).toMatchObject({
      status: "PENDING",
      attempts: 0,
      nextRetryAt: RESET,
      lastError:
        "quota:daily_quota_exceeded: held until the sending quota resets",
    });
    expect(await read(ids.credential)).toMatchObject({
      status: "PENDING",
      nextRetryAt: new Date(NOW.getTime() - 10 * MINUTE),
      lastError: null,
    });
    expect((await read(ids.later)).nextRetryAt).toEqual(
      new Date(NOW.getTime() + 120 * MINUTE),
    );
  });

  it("sleeps the idle probe until the reset, then sends the organisation-funded booking and the co-presenter notice", async () => {
    const domain = `quota-${randomUUID()}.test`;
    const ids = await seed(domain, [
      {
        name: "orgbooking",
        emailType: "APPOINTMENT_BOOKED",
        entityRef: `appointment:${randomUUID()}`,
        dueMinutesAgo: 30,
      },
      {
        name: "copresenter",
        emailType: "collaborator_accepted",
        entityRef: `collaborator:${randomUUID()}:accepted`,
        dueMinutesAgo: 20,
      },
    ]);
    const { store, probe } = scoped(domain);
    const send = jest
      .fn()
      .mockResolvedValueOnce(refused("daily_quota_exceeded"))
      .mockResolvedValue(accepted);

    await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => NOW.getTime(),
    });
    expect(await probe(new Date(NOW.getTime() + MINUTE))).toBe(false);
    expect(await probe(new Date(RESET.getTime() - 1))).toBe(false);
    expect(await probe(RESET)).toBe(true);

    const after = await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => RESET.getTime(),
    });

    expect(send).toHaveBeenCalledTimes(3);
    expect(after.sent).toBe(2);
    for (const id of [ids.orgbooking, ids.copresenter]) {
      expect(await read(id)).toMatchObject({ status: "SENT", lastError: null });
    }
    expect(await probe(RESET)).toBe(true);
  });

  it("keeps a quota-only row replayable past 23 hours, and not one that once timed out", async () => {
    const domain = `quota-${randomUUID()}.test`;
    const ids = await seed(domain, [
      {
        name: "quotaonly",
        emailType: "APPOINTMENT_CANCELLED",
        entityRef: `appointment:${randomUUID()}`,
        dueMinutesAgo: 30,
      },
      {
        name: "timedout",
        emailType: "REFUND_PROCESSED",
        entityRef: `refund:${randomUUID()}`,
        dueMinutesAgo: 20,
      },
    ]);
    const { store } = scoped(domain);
    const run = (send: jest.Mock, at: Date) =>
      runEmailRetryTick({
        prisma: store,
        resend: sender(send),
        now: () => at.getTime(),
      });

    await run(
      jest.fn().mockResolvedValue(refused("daily_quota_exceeded")),
      NOW,
    );
    await prisma.emailOutbox.update({
      where: { id: ids.timedout },
      data: { nextRetryAt: NOW },
    });
    const timeout = new DOMException("aborted", "TimeoutError");
    await run(jest.fn().mockRejectedValue(timeout), NOW);
    await run(
      jest.fn().mockResolvedValue(refused("validation_error", 422)),
      RESET,
    );

    const later = new Date(RESET.getTime() + 30 * 60 * MINUTE);
    const quotaOnly = await read(ids.quotaonly);
    const timedOut = await read(ids.timedout);
    expect(quotaOnly).toMatchObject({
      status: "DEAD_LETTER",
      firstAttemptAt: null,
    });
    expect(timedOut.status).toBe("DEAD_LETTER");
    expect(timedOut.firstAttemptAt).toEqual(NOW);
    expect(emailReplayRefusal(quotaOnly, later)).toBeNull();
    expect(emailReplayRefusal(timedOut, later)).toBe("provider_review");
  });
});

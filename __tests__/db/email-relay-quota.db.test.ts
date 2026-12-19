/**
 * The account-wide sending stop against real Postgres: a quota refusal writes
 * the stop with the refused row and holds the queue behind it in one
 * transaction; nothing calls the provider before the deadline, not the relay
 * and not an inline send; the idle probe reads only the stop; past the
 * deadline one trial send ends it; and a send that timed out is never resent
 * once the stop has carried it past the provider's replay window.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

const mockInlineSend = jest.fn();
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: (...args: unknown[]) => mockInlineSend(...args) },
  })),
}));

import prisma from "../../lib/prisma";
import {
  hasEmailRetryWork,
  relayLeftDueMail,
  runEmailRetryTick,
  type FailedEmailStore,
  type RelaySender,
  type RetryWorkReader,
} from "../../jobs/email/retry-failed-emails";
import { attempt, stage } from "../../lib/email/deliver";
import { emailReplayRefusal } from "../../lib/email/replay-policy";
import {
  endSendingStop,
  passCredentialGate,
  passSendingGate,
  readSendingStop,
  recordSendingStop,
} from "../../lib/email/sending-stop";

const MINUTE = 60_000;
// Real time: the inline send reads the clock itself.
const NOW = new Date(Math.floor(Date.now() / MINUTE) * MINUTE);
const RESET = new Date(
  Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate() + 1),
);
const OLD_KEY = process.env.RESEND_API_KEY;

beforeAll(() => {
  process.env.RESEND_API_KEY = "re_db_tier_fake";
});
afterAll(() => {
  if (OLD_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = OLD_KEY;
});
// One provider account, one row: no case may leave a stop for the next.
afterEach(() => prisma.emailSendingStop.deleteMany());

/** The relay's reads and writes, limited to one test's recipients, with the probe's reads counted. */
function scoped(domain: string) {
  const scope = (where: Prisma.EmailOutboxWhereInput | undefined) => ({
    AND: [where ?? {}, { recipient: { endsWith: domain } }],
  });
  const store: FailedEmailStore = {
    user: prisma.user,
    emailSuppression: prisma.emailSuppression,
    emailSendingStop: prisma.emailSendingStop,
    $queryRaw: prisma.$queryRaw.bind(prisma),
    $transaction: (fn) =>
      prisma.$transaction((tx) =>
        fn({
          $queryRaw: tx.$queryRaw.bind(tx),
          emailOutbox: {
            updateMany: (args) =>
              tx.emailOutbox.updateMany({ ...args, where: scope(args.where) }),
          },
          emailBatchOutbox: tx.emailBatchOutbox,
        }),
      ),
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
  const reads = { count: 0 };
  const counted =
    <A, R>(read: (args: A) => Promise<R>) =>
    (args: A) => {
      reads.count += 1;
      return read(args);
    };
  const probeDb: RetryWorkReader = {
    emailSendingStop: {
      findUnique: counted((args) => prisma.emailSendingStop.findUnique(args)),
    },
    emailOutbox: {
      findFirst: counted((args) =>
        prisma.emailOutbox.findFirst({ ...args, where: scope(args.where) }),
      ),
    },
    emailBatchOutbox: { findFirst: counted(async () => null) },
    // A newsletter campaign is due throughout: the stop must still put the probe to sleep.
    campaign: { findFirst: counted(async () => ({ id: "due-campaign" })) },
  };
  const probe = async (at: Date) => {
    reads.count = 0;
    const work = await hasEmailRetryWork(probeDb, at, () => false);
    return { work, reads: reads.count };
  };
  const dueAtHandoff = (at: Date) =>
    relayLeftDueMail(
      {
        emailOutbox: {
          findFirst: (args) =>
            prisma.emailOutbox.findFirst({ ...args, where: scope(args.where) }),
        },
      },
      at,
    );
  return { store, probe, dueAtHandoff };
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
const accepted = () => ({
  data: { id: `re-${randomUUID()}` },
  error: null,
  headers: null,
});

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

const orgBooking = () => ({
  name: "orgbooking",
  emailType: "APPOINTMENT_BOOKED",
  entityRef: `appointment:${randomUUID()}`,
  dueMinutesAgo: 30,
});
const coPresenter = () => ({
  name: "copresenter",
  emailType: "collaborator_accepted",
  entityRef: `collaborator:${randomUUID()}:accepted`,
  dueMinutesAgo: 20,
});

describe("the sending stop", () => {
  it("writes the stop with the refused row and holds the queue behind it, then nothing reaches the provider before the deadline", async () => {
    const domain = `stop-${randomUUID()}.test`;
    const ids = await seed(domain, [
      { ...orgBooking(), status: "RETRY", attempts: 2 },
      coPresenter(),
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
        dueMinutesAgo: -1,
        status: "RETRY",
      },
    ]);
    const { store, probe } = scoped(domain);
    const send = jest.fn().mockResolvedValue(refused("daily_quota_exceeded"));

    const result = await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => NOW.getTime(),
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ held: 3, stoppedBy: "quota_daily" });
    expect(await readSendingStop(prisma)).toMatchObject({
      reason: "DAILY_QUOTA",
      until: RESET,
      refusal: "daily_quota_exceeded: daily_quota_exceeded refused",
    });
    expect(await read(ids.orgbooking)).toMatchObject({
      status: "RETRY",
      attempts: 2,
      nextRetryAt: RESET,
      firstAttemptAt: null,
      lastError:
        "stopped:daily_quota: daily_quota_exceeded: daily_quota_exceeded refused",
    });
    for (const name of ["copresenter", "later"]) {
      expect(await read(ids[name])).toMatchObject({
        attempts: 0,
        nextRetryAt: RESET,
      });
    }
    expect(await read(ids.credential)).toMatchObject({
      status: "PENDING",
      nextRetryAt: new Date(NOW.getTime() - 10 * MINUTE),
    });

    // A second relay run, an inline send and the idle probe during the stop.
    await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => NOW.getTime() + MINUTE,
    });
    const message = {
      from: "Familiarise <bookings@mail.test>",
      to: `inline@${domain}`,
      subject: "Booked",
      html: "<p>booked</p>",
    };
    const staged = await stage(message, "APPOINTMENT_BOOKED");
    await attempt(staged, message, "APPOINTMENT_BOOKED", { budgetMs: 1_000 });

    expect(send).toHaveBeenCalledTimes(1);
    expect(mockInlineSend).not.toHaveBeenCalled();
    expect((await read(staged?.id ?? "")).nextRetryAt).toEqual(RESET);
    expect(await probe(new Date(RESET.getTime() - 1))).toEqual({
      work: false,
      // The stop, then the two bounded reads for receipts and expired anchors.
      reads: 3,
    });
  });

  it("lets exactly one sender make the trial send past the deadline; its success ends the stop and the held mail goes", async () => {
    const domain = `stop-${randomUUID()}.test`;
    const ids = await seed(domain, [orgBooking(), coPresenter()]);
    const { store, probe } = scoped(domain);
    await runEmailRetryTick({
      prisma: store,
      resend: sender(
        jest.fn().mockResolvedValue(refused("daily_quota_exceeded")),
      ),
      now: () => NOW.getTime(),
    });
    expect((await probe(RESET)).work).toBe(true);

    const gates = await Promise.all(
      [1, 2, 3].map(() => passSendingGate(prisma, RESET)),
    );
    expect(gates.filter((gate) => gate.open)).toHaveLength(1);
    // That claim lapses unused, as if its worker died; the relay claims again.
    const later = new Date(RESET.getTime() + 5 * MINUTE);
    const send = jest.fn().mockImplementation(async () => accepted());
    const after = await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => later.getTime(),
    });

    expect(after.sent).toBe(2);
    expect(await readSendingStop(prisma)).toBeNull();
    for (const id of [ids.orgbooking, ids.copresenter]) {
      expect(await read(id)).toMatchObject({ status: "SENT", lastError: null });
    }
  });

  it("closes a send that timed out as unconfirmed once the stop carries it past 23 hours, without resending it", async () => {
    const domain = `stop-${randomUUID()}.test`;
    const ids = await seed(domain, [
      {
        name: "timedout",
        emailType: "REFUND_PROCESSED",
        entityRef: `refund:${randomUUID()}`,
        dueMinutesAgo: 40,
      },
      {
        name: "quotaonly",
        emailType: "APPOINTMENT_CANCELLED",
        entityRef: `appointment:${randomUUID()}`,
        dueMinutesAgo: 30,
      },
    ]);
    const { store } = scoped(domain);
    const run = (send: jest.Mock, at: Date) =>
      runEmailRetryTick({
        prisma: store,
        resend: sender(send),
        now: () => at.getTime(),
      });

    // The first send times out; the second meets the monthly quota.
    const timeout = new DOMException("aborted", "TimeoutError");
    await run(
      jest
        .fn()
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(refused("monthly_quota_exceeded")),
      NOW,
    );
    expect((await read(ids.timedout)).firstAttemptAt).toEqual(NOW);
    // Refused hourly trials keep the monthly stop until a day has gone by.
    const dayLater = new Date(NOW.getTime() + 24 * 60 * MINUTE);
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { until: new Date(dayLater.getTime() - MINUTE) },
    });
    const send = jest.fn().mockImplementation(async () => accepted());
    await run(send, dayLater);

    const timedOut = await read(ids.timedout);
    expect(timedOut).toMatchObject({
      status: "DEAD_LETTER",
      lastError: "review:provider_acceptance_unknown",
      firstAttemptAt: NOW,
    });
    expect(emailReplayRefusal(timedOut, dayLater)).toBe("provider_review");
    expect(send.mock.calls.map(([payload]) => payload.to)).toEqual([
      `quotaonly@${domain}`,
    ]);
    expect(await read(ids.quotaonly)).toMatchObject({
      status: "SENT",
      firstAttemptAt: dayLater,
    });
  });

  it("keeps the stop when a refusal lands while a trial is in flight, so the trial's success cannot end it", async () => {
    const past = new Date(NOW.getTime() - MINUTE);
    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "DAILY_QUOTA",
        refusal: "daily_quota_exceeded: reached",
        refusedAt: new Date(past.getTime() - MINUTE),
        until: past,
      }),
    );
    const gate = await passSendingGate(prisma, NOW);
    if (!gate.open || !gate.trialUntil) throw new Error("no trial claimed");

    // A send admitted before the trial comes back rate limited for 30 seconds.
    const pausedUntil = new Date(NOW.getTime() + 30_000);
    const recorded = await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "RATE_LIMIT",
        refusal: "rate_limit_exceeded: slow down",
        refusedAt: NOW,
        until: pausedUntil,
      }),
    );
    await endSendingStop(prisma, gate.trialUntil);

    expect(recorded).toMatchObject({ alert: false });
    expect(await readSendingStop(prisma)).toMatchObject({
      reason: "RATE_LIMIT",
      until: pausedUntil,
    });
  });

  it("holds campaigns back only while transactional mail is due at the handoff", async () => {
    const domain = `stop-${randomUUID()}.test`;
    const { dueAtHandoff } = scoped(domain);
    await seed(domain, [
      {
        name: "later",
        emailType: "PAYMENT_SUCCESS",
        entityRef: `payment:${randomUUID()}`,
        dueMinutesAgo: -30,
        status: "RETRY",
      },
      {
        name: "campaign",
        emailType: "NEWSLETTER_BROADCAST",
        entityRef: `campaign:${randomUUID()}`,
        dueMinutesAgo: 5,
      },
      {
        name: "code",
        emailType: "EMAIL_VERIFICATION",
        entityRef: `user:${randomUUID()}`,
        dueMinutesAgo: 5,
      },
    ]);
    expect(await dueAtHandoff(NOW)).toBe(false);

    // A row whose recipient recheck threw stays due; so does one that fell due mid-run.
    await seed(domain, [orgBooking()]);
    expect(await dueAtHandoff(NOW)).toBe(true);
  });

  it("keeps a credential send closed when the stop it waited out was extended during the wait", async () => {
    const pause = (ms: number) => ({
      reason: "RATE_LIMIT" as const,
      refusal: "rate_limit_exceeded: slow down",
      refusedAt: new Date(),
      until: new Date(Date.now() + ms),
    });
    await prisma.$transaction((tx) => recordSendingStop(tx, pause(200)));

    const gate = await passCredentialGate(prisma, async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      // Another send is refused again while this one waits.
      await prisma.$transaction((tx) => recordSendingStop(tx, pause(2_000)));
    });

    expect(gate.open).toBe(false);
    expect(await readSendingStop(prisma)).toMatchObject({
      trialUntil: null,
    });
  });

  it("alerts on the write that first makes a stop actionable, also when a quota extends a quiet rate-limit pause", async () => {
    const pause = {
      reason: "RATE_LIMIT" as const,
      refusal: "rate_limit_exceeded: slow down",
      refusedAt: NOW,
      until: new Date(NOW.getTime() + MINUTE),
    };
    const daily = {
      reason: "DAILY_QUOTA" as const,
      refusal: "daily_quota_exceeded: reached",
      refusedAt: NOW,
      until: RESET,
    };
    const record = (stop: typeof pause | typeof daily) =>
      prisma.$transaction((tx) => recordSendingStop(tx, stop));

    const alerts = [
      (await record(pause)).alert,
      (await record(daily)).alert,
      (await record(daily)).alert,
    ];

    expect(alerts).toEqual([false, true, false]);
  });

  it("expires a send past 23 hours and settles a receipt while the stop holds, without a call", async () => {
    const domain = `stop-${randomUUID()}.test`;
    const ids = await seed(domain, [
      {
        name: "timedout",
        emailType: "REFUND_PROCESSED",
        entityRef: `refund:${randomUUID()}`,
        // Held to the deadline, so never due while the stop lasts.
        dueMinutesAgo: -60,
        status: "RETRY",
        attempts: 1,
      },
      { ...coPresenter(), dueMinutesAgo: -60, status: "RETRY" },
    ]);
    const dayAgo = new Date(NOW.getTime() - 24 * 60 * MINUTE);
    await prisma.emailOutbox.update({
      where: { id: ids.timedout },
      data: { firstAttemptAt: dayAgo },
    });
    await prisma.emailOutbox.update({
      where: { id: ids.copresenter },
      data: { resendId: `re-${randomUUID()}` },
    });
    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "DAILY_QUOTA",
        refusal: "daily_quota_exceeded: reached",
        refusedAt: NOW,
        until: RESET,
      }),
    );
    const { store, probe } = scoped(domain);
    const send = jest.fn();

    expect((await probe(NOW)).work).toBe(true);
    await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => NOW.getTime(),
    });

    expect(send).not.toHaveBeenCalled();
    expect(await read(ids.timedout)).toMatchObject({
      status: "DEAD_LETTER",
      lastError: "review:provider_acceptance_unknown",
    });
    expect((await read(ids.copresenter)).status).toBe("SENT");
    expect((await probe(NOW)).work).toBe(false);
  });
});

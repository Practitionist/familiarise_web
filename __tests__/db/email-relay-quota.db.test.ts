/**
 * The account-wide sending stop against real Postgres: a quota refusal writes
 * the stop with the refused row and holds the queue behind it in one
 * transaction; nothing calls the provider before the deadline, not the relay
 * and not an inline send; the idle probe reads only the stop; past the
 * deadline one trial send ends it; and a send that timed out is never resent
 * once the stop has carried it past the provider's replay window. The quota
 * reserves: one statement records used and limit, announces a window's first
 * line once and writes the stop at 100%; held tiers go again in tier order.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

const mockInlineSend = jest.fn();
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: (...args: unknown[]) => mockInlineSend(...args) },
  })),
}));

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import prisma from "../../lib/prisma";
import { sendingStopPolicy } from "../../lib/auth/sending-stop-policy";
import { scrubMailFootprintTx } from "../../lib/compliance/erasure/mail-footprint";
import {
  noteSendQuota,
  quotaFromHeaders,
  recordQuotaUsage,
} from "../../lib/email/sending-quota";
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
  confirmDispatch,
  credentialMailBlocked,
  passCredentialGate,
  passSendingGate,
  readSendingStop,
  recordSendingStop,
  stopSending,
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
    deliveryCategory?: "APPOINTMENTS";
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
        deliveryCategory: row.deliveryCategory ?? null,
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
    // The call's last check reads the database clock: the deadline is moved into its past too.
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { until: new Date(Date.now() - MINUTE) },
    });

    const gates = await Promise.all(
      [1, 2, 3].map(() => passSendingGate(prisma, RESET, "REQUIRED")),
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
    // The call's last check reads the database clock, so the deadline is in its past as well.
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { until: new Date(Date.now() - MINUTE) },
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
    const gate = await passSendingGate(prisma, NOW, "REQUIRED");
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
    const { trialUntil } = gate;
    await noteSendQuota(prisma, null, { accepted: 1, trialUntil });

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

const MONTH_END = new Date(
  Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() + 1, 1),
);
const freeRead = (dailyUsed: number, dailyLimit = 100) => ({
  read: true,
  daily: { used: dailyUsed, limit: dailyLimit, resetsAt: RESET },
  monthly: { used: 500, limit: 3_000, resetsAt: MONTH_END },
});

/** Three queued messages, one per tier that a reserve can hold. */
const tierRows = () => [
  {
    name: "required",
    emailType: "PAYMENT_SUCCESS",
    entityRef: `payment:${randomUUID()}`,
    dueMinutesAgo: 30,
  },
  {
    name: "optional",
    emailType: "APPOINTMENT_BOOKED",
    entityRef: `appointment:${randomUUID()}`,
    dueMinutesAgo: 20,
    deliveryCategory: "APPOINTMENTS" as const,
  },
  {
    name: "campaign",
    emailType: "NEWSLETTER_BROADCAST",
    entityRef: `newsletter:${randomUUID()}`,
    dueMinutesAgo: 10,
  },
];

describe("quota reserves", () => {
  it("records quota counts atomically: used never falls within a window, a limit comes only from a read, and one write announces the first line", async () => {
    const first = await recordQuotaUsage(prisma, freeRead(40), NOW);
    expect(first).toMatchObject({ crossed: [], stopAlert: false, stop: null });

    const headers = (used: number) =>
      quotaFromHeaders({ "x-resend-daily-quota": String(used) }, NOW);
    const racing = await Promise.all(
      [55, 51, 60, 52].map((used) =>
        recordQuotaUsage(prisma, headers(used) ?? { read: false }, NOW),
      ),
    );
    expect(racing.filter((r) => r.crossed.length > 0)).toHaveLength(1);
    expect(racing.flatMap((r) => r.crossed)).toEqual(["daily"]);
    await recordQuotaUsage(prisma, headers(45) ?? { read: false }, NOW);

    expect(
      await prisma.emailSendingStop.findUniqueOrThrow({
        where: { provider: "resend" },
        select: {
          dailyUsed: true,
          dailyLimit: true,
          dailyResetsAt: true,
          monthlyUsed: true,
          monthlyLimit: true,
          until: true,
        },
      }),
    ).toEqual({
      dailyUsed: 60,
      dailyLimit: 100,
      dailyResetsAt: RESET,
      monthlyUsed: 500,
      monthlyLimit: 3_000,
      until: null,
    });
    // A new window starts from its own count.
    const nextDay = new Date(RESET.getTime() + 24 * 60 * MINUTE);
    const fresh = await recordQuotaUsage(
      prisma,
      { read: false, daily: { used: 3, resetsAt: nextDay } },
      NOW,
    );
    expect(fresh.usage.daily).toEqual({
      used: 3,
      limit: 100,
      resetsAt: nextDay,
    });
  });

  it("writes the stop at 100% until the reset, once, and sign-up, a code and a reset link are then refused alike for a known and an unknown address", async () => {
    const mailed: string[] = [];
    const memory = {
      user: [] as Record<string, unknown>[],
      session: [] as Record<string, unknown>[],
      account: [] as Record<string, unknown>[],
      verification: [] as Record<string, unknown>[],
    };
    const APP = "http://localhost:3000";
    const auth = betterAuth({
      secret: "test-secret-that-is-at-least-32-characters",
      baseURL: APP,
      database: memoryAdapter(memory),
      emailAndPassword: {
        enabled: true,
        requireEmailVerification: true,
        sendResetPassword: async ({ user }) => {
          mailed.push(`reset:${user.email}`);
        },
      },
      plugins: [
        sendingStopPolicy,
        emailOTP({
          overrideDefaultEmailVerification: true,
          sendVerificationOTP: async ({ email }) => {
            mailed.push(`code:${email}`);
          },
        }),
      ],
    });
    const call = (path: string, body: unknown) =>
      auth.handler(
        new Request(`${APP}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: APP },
          body: JSON.stringify(body),
        }),
      );
    await call("/sign-up/email", {
      email: "known@quota.test",
      password: "correct-horse-battery-1",
      name: "Known",
    });

    const full = await recordQuotaUsage(prisma, freeRead(100), NOW);
    const again = await recordQuotaUsage(prisma, freeRead(100), NOW);
    expect(full).toMatchObject({
      stopAlert: true,
      stop: {
        reason: "DAILY_QUOTA",
        until: RESET,
        refusal: "daily quota used: 100 of 100",
      },
    });
    expect(again.stopAlert).toBe(false);
    const stop = await readSendingStop(prisma);
    expect(credentialMailBlocked(stop, new Date())).toBe(true);

    mailed.length = 0;
    const requests: Array<[string, Record<string, unknown>]> = [
      [
        "/sign-up/email",
        {
          email: "new@quota.test",
          password: "correct-horse-battery-1",
          name: "New",
        },
      ],
      ["/request-password-reset", { email: "known@quota.test" }],
      ["/request-password-reset", { email: "nobody@quota.test" }],
      [
        "/email-otp/send-verification-otp",
        { email: "known@quota.test", type: "email-verification" },
      ],
      [
        "/email-otp/send-verification-otp",
        { email: "nobody@quota.test", type: "email-verification" },
      ],
    ];
    const answers = [];
    for (const [path, body] of requests) {
      const res = await call(path, body);
      answers.push(
        JSON.stringify({ status: res.status, body: await res.json() }),
      );
    }
    expect(new Set(answers).size).toBe(1);
    expect(JSON.parse(answers[0])).toMatchObject({
      status: 503,
      body: {
        code: "EMAIL_SENDING_STOPPED",
        sendingStop: { reason: "DAILY_QUOTA", until: RESET.toISOString() },
      },
    });
    expect(mailed).toEqual([]);
  });

  it("holds the tiers past their lines and, when the window resets, sends them highest tier first", async () => {
    const domain = `reserve-${randomUUID()}.test`;
    const ids = await seed(domain, tierRows());
    const { store } = scoped(domain);
    await recordQuotaUsage(prisma, freeRead(95), NOW);
    const send = jest.fn().mockImplementation(async () => accepted());

    const held = await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => NOW.getTime(),
    });

    expect(send).not.toHaveBeenCalled();
    expect(held).toMatchObject({ reserved: 3, stoppedBy: null });
    const due = await Promise.all(
      [ids.required, ids.optional, ids.campaign].map(async (id) =>
        (await read(id)).nextRetryAt?.getTime(),
      ),
    );
    expect(due).toEqual([0, 1_000, 2_000].map((ms) => RESET.getTime() + ms));
    expect((await read(ids.optional)).lastError).toBe(
      "reserved:optional: daily quota 95 of 100 used",
    );

    // The call's last check reads the database clock, so the reset is in its past too.
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { dailyResetsAt: new Date(Date.now() - MINUTE) },
    });
    const after = await runEmailRetryTick({
      prisma: store,
      resend: sender(send),
      now: () => RESET.getTime() + MINUTE,
    });

    expect(after.sent).toBe(3);
    expect(send.mock.calls.map(([message]) => message.subject)).toEqual([
      "required",
      "optional",
      "campaign",
    ]);
  });

  it("releases held mail as soon as a later read shows room, such as a raised limit, highest tier first", async () => {
    const domain = `reserve-${randomUUID()}.test`;
    const ids = await seed(domain, tierRows());
    const { store } = scoped(domain);
    const send = jest.fn().mockImplementation(async () => accepted());
    const reading = { current: freeRead(95) };
    const usageSender = (): RelaySender => ({
      ...sender(send),
      usage: {
        get: async () => {
          const { daily, monthly } = reading.current;
          const window = (w: typeof daily) => ({
            used: w.used,
            limit: w.limit,
            sent: w.used,
            received: 0,
            resets_at: w.resetsAt.toISOString(),
          });
          return {
            data: {
              object: "usage" as const,
              emails: { daily: window(daily), monthly: window(monthly) },
            },
            error: null,
            headers: null,
          } as unknown as Awaited<
            ReturnType<NonNullable<RelaySender["usage"]>["get"]>
          >;
        },
      },
    });

    await runEmailRetryTick({
      prisma: store,
      resend: usageSender(),
      now: () => NOW.getTime(),
    });
    expect(send).not.toHaveBeenCalled();
    expect((await read(ids.campaign)).nextRetryAt).toEqual(
      new Date(RESET.getTime() + 2_000),
    );

    // The plan's day now allows 1,000: nothing is past a line.
    reading.current = freeRead(95, 1_000);
    const later = NOW.getTime() + MINUTE;
    await runEmailRetryTick({
      prisma: store,
      resend: usageSender(),
      now: () => later,
    });
    await runEmailRetryTick({
      prisma: store,
      resend: usageSender(),
      now: () => later + MINUTE,
    });

    expect(send.mock.calls.map(([message]) => message.subject)).toEqual([
      "required",
      "optional",
      "campaign",
    ]);
    for (const id of [ids.required, ids.optional, ids.campaign]) {
      expect((await read(id)).status).toBe("SENT");
    }
  });
});

describe("the admission checked right before a call", () => {
  it("makes no call under a trial whose lease lapsed on the database clock while the sender was paused", async () => {
    const domain = `lease-${randomUUID()}.test`;
    await seed(domain, [orgBooking()]);
    // The sender's clock is three minutes behind the database: its two-minute lease has lapsed.
    const paused = Date.now() - 3 * MINUTE;
    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "RATE_LIMIT",
        refusal: "rate_limit_exceeded: slow down",
        refusedAt: new Date(paused - 10 * MINUTE),
        until: new Date(paused - 5 * MINUTE),
      }),
    );
    const send = jest.fn().mockImplementation(async () => accepted());

    await runEmailRetryTick({
      prisma: scoped(domain).store,
      resend: sender(send),
      now: () => paused,
    });

    expect(send).not.toHaveBeenCalled();
    // The lapsed claim is free for the next sender.
    expect((await passSendingGate(prisma, new Date(), "REQUIRED")).open).toBe(
      true,
    );
  });
});

describe("the idle probe during a stop the quota limit wrote", () => {
  it("wakes the job for its usage read, though no receipt or expired send is waiting", async () => {
    const domain = `limitstop-${randomUUID()}.test`;
    await seed(domain, [{ ...orgBooking(), dueMinutesAgo: -60 }]);
    await recordQuotaUsage(prisma, freeRead(100), NOW);
    expect(await readSendingStop(prisma)).toMatchObject({ until: RESET });

    expect((await scoped(domain).probe(NOW)).work).toBe(true);
  });
});

describe("the queue a stop holds", () => {
  it("holds required and optional mail with no entity reference, each tier a second apart", async () => {
    const domain = `hold-${randomUUID()}.test`;
    const due = new Date(NOW.getTime() - MINUTE);
    const row = (name: string, deliveryCategory: "APPOINTMENTS" | null) =>
      prisma.emailOutbox.create({
        data: {
          recipient: `${name}@${domain}`,
          subject: name,
          htmlBody: "<p>hi</p>",
          emailType: "PAYMENT_SUCCESS",
          deliveryCategory,
          status: "PENDING",
          nextRetryAt: due,
        },
        select: { id: true },
      });
    const required = await row("required", null);
    const optional = await row("optional", "APPOINTMENTS");

    const outcome = await stopSending(
      scoped(domain).store,
      {
        reason: "DAILY_QUOTA",
        refusal: "daily_quota_exceeded: reached",
        refusedAt: NOW,
        until: RESET,
      },
      async () => 0,
    );

    expect(outcome?.held).toBe(2);
    expect((await read(required.id)).nextRetryAt).toEqual(RESET);
    expect((await read(optional.id)).nextRetryAt).toEqual(
      new Date(RESET.getTime() + 1_000),
    );
  });
});

describe("an erasure that commits while a send waits at the gate", () => {
  /** The relay's store, limited to one row and one batch, erasing `email` on the gate's read. */
  function erasingAtGate(
    scope: { rowId?: string; batchId?: string },
    email: string,
  ): FailedEmailStore {
    let reads = 0;
    const base = scoped("@none.invalid").store;
    return {
      ...base,
      // The claim right before the call must reach the row, or no case here could ever send.
      $transaction: (fn) => prisma.$transaction((tx) => fn(tx)),
      emailSendingStop: {
        ...prisma.emailSendingStop,
        findUnique: async (args) => {
          reads += 1;
          // The run reads the stop first; the second read is this send's gate.
          if (reads === 2) {
            await prisma.$transaction((tx) =>
              scrubMailFootprintTx(tx, { userId: randomUUID(), email }),
            );
          }
          return prisma.emailSendingStop.findUnique(args);
        },
      },
      emailOutbox: {
        findMany: async (args) =>
          scope.rowId
            ? prisma.emailOutbox.findMany({
                ...args,
                where: { AND: [args.where ?? {}, { id: scope.rowId }] },
              })
            : [],
        updateMany: (args) => prisma.emailOutbox.updateMany(args),
      },
      emailBatchOutbox: {
        findMany: async (args) =>
          scope.batchId
            ? prisma.emailBatchOutbox.findMany({
                ...args,
                where: { AND: [args.where ?? {}, { id: scope.batchId }] },
              })
            : [],
        updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
      },
    };
  }

  it("sends a batch nothing from the copy it read once the erasure narrowed it, and the rest on the next run", async () => {
    const domain = `erase-${randomUUID()}.test`;
    const keep = {
      from: "news@mail.test",
      to: `keep@${domain}`,
      subject: "s",
      html: "<p/>",
    };
    const gone = { ...keep, to: `gone@${domain}` };
    const batch = await prisma.emailBatchOutbox.create({
      data: {
        idempotencyKey: `NEWSLETTER_BROADCAST/${randomUUID()}`,
        emailType: "NEWSLETTER_BROADCAST",
        payload: [keep, gone],
        nextRetryAt: new Date(NOW.getTime() - MINUTE),
      },
      select: { id: true },
    });
    const batchSend = jest
      .fn()
      .mockResolvedValue({ data: {}, error: null, headers: null });
    const relaySender: RelaySender = {
      emails: { send: jest.fn() },
      batch: { send: batchSend },
    };

    await runEmailRetryTick({
      prisma: erasingAtGate({ batchId: batch.id }, gone.to),
      resend: relaySender,
      now: () => NOW.getTime(),
    });

    expect(batchSend).not.toHaveBeenCalled();
    expect(
      await prisma.emailBatchOutbox.findUniqueOrThrow({
        where: { id: batch.id },
        select: { payload: true, firstAttemptAt: true },
      }),
    ).toEqual({ payload: [keep], firstAttemptAt: null });

    await runEmailRetryTick({
      prisma: erasingAtGate({ batchId: batch.id }, `nobody@${domain}`),
      resend: relaySender,
      now: () => NOW.getTime() + MINUTE,
    });
    expect(batchSend).toHaveBeenCalledTimes(1);
    expect(batchSend.mock.calls[0][0]).toEqual([keep]);
  });

  it("sends support nothing from the copy it read once the erasure redacted a contact form row", async () => {
    const visitor = `visitor@erase-${randomUUID()}.test`;
    const row = await prisma.emailOutbox.create({
      data: {
        recipient: `support-${randomUUID()}@mail.test`,
        replyTo: visitor,
        subject: "[Contact] my story",
        htmlBody: "<p>my story</p>",
        emailType: "CONTACT_INQUIRY",
        entityRef: `contact:${visitor}`,
        nextRetryAt: new Date(NOW.getTime() - MINUTE),
      },
      select: { id: true },
    });
    const send = jest.fn().mockImplementation(async () => accepted());

    await runEmailRetryTick({
      prisma: erasingAtGate({ rowId: row.id }, visitor),
      resend: sender(send),
      now: () => NOW.getTime(),
    });

    expect(send).not.toHaveBeenCalled();
    // Nothing is left of the message, so nothing is sent later either.
    expect(await read(row.id)).toMatchObject({
      status: "DEAD_LETTER",
      lastError: "policy:recipient_erased",
    });
  });

  it("sends a single row nothing once the erasure dead-lettered it", async () => {
    const domain = `erase-${randomUUID()}.test`;
    const ids = await seed(domain, [orgBooking()]);
    const send = jest.fn().mockImplementation(async () => accepted());

    await runEmailRetryTick({
      prisma: erasingAtGate({ rowId: ids.orgbooking }, `orgbooking@${domain}`),
      resend: sender(send),
      now: () => NOW.getTime(),
    });

    expect(send).not.toHaveBeenCalled();
    expect(await read(ids.orgbooking)).toMatchObject({
      status: "DEAD_LETTER",
      firstAttemptAt: null,
    });
  });
});

describe("an erasure that commits after the gate, before the last check", () => {
  it("sends nothing from a batch whose trial was claimed when the erasure narrowed it", async () => {
    const domain = `erase-late-${randomUUID()}.test`;
    const keep = {
      from: "news@mail.test",
      to: `keep@${domain}`,
      subject: "s",
      html: "<p/>",
    };
    const gone = { ...keep, to: `gone@${domain}` };
    const batch = await prisma.emailBatchOutbox.create({
      data: {
        idempotencyKey: `NEWSLETTER_BROADCAST/${randomUUID()}`,
        emailType: "NEWSLETTER_BROADCAST",
        payload: [keep, gone],
        nextRetryAt: new Date(NOW.getTime() - MINUTE),
      },
      select: { id: true },
    });
    // An elapsed stop, so the gate claims the trial; the erasure commits on the first stop read after that claim.
    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "RATE_LIMIT",
        refusal: "rate_limit_exceeded: slow down",
        refusedAt: new Date(Date.now() - 10 * MINUTE),
        until: new Date(Date.now() - 5 * MINUTE),
      }),
    );
    const state = { claimed: false, erased: false };
    const eraseOnce = async () => {
      if (!state.claimed || state.erased) return;
      state.erased = true;
      await prisma.$transaction((tx) =>
        scrubMailFootprintTx(tx, { userId: randomUUID(), email: gone.to }),
      );
    };
    const base = scoped("@none.invalid").store;
    const store: FailedEmailStore = {
      ...base,
      emailSendingStop: {
        findUnique: async (args) => {
          await eraseOnce();
          return prisma.emailSendingStop.findUnique(args);
        },
        updateMany: async (args) => {
          if (args.data.trialUntil instanceof Date) state.claimed = true;
          return prisma.emailSendingStop.updateMany(args);
        },
      },
      $transaction: (fn) =>
        prisma.$transaction((tx) =>
          fn({
            $queryRaw: async (
              sql: TemplateStringsArray,
              ...values: unknown[]
            ) => {
              await eraseOnce();
              return tx.$queryRaw(sql, ...values);
            },
            emailOutbox: tx.emailOutbox,
            emailBatchOutbox: tx.emailBatchOutbox,
          }),
        ),
      emailOutbox: {
        findMany: async () => [],
        updateMany: (args) => prisma.emailOutbox.updateMany(args),
      },
      emailBatchOutbox: {
        findMany: (args) =>
          prisma.emailBatchOutbox.findMany({
            ...args,
            where: { AND: [args.where ?? {}, { id: batch.id }] },
          }),
        updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
      },
    };
    const batchSend = jest
      .fn()
      .mockResolvedValue({ data: {}, error: null, headers: null });

    await runEmailRetryTick({
      prisma: store,
      resend: { emails: { send: jest.fn() }, batch: { send: batchSend } },
      now: () => Date.now(),
    });

    expect(state.erased).toBe(true);
    expect(batchSend).not.toHaveBeenCalled();
  });

  it("sends nothing inline from a copy the erasure changed", async () => {
    const visitor = `visitor@erase-${randomUUID()}.test`;
    const message = {
      from: "Familiarise <notifications@mail.test>",
      to: `support-${randomUUID()}@mail.test`,
      replyTo: visitor,
      subject: "[Contact] my story",
      html: "<p>my story</p>",
    };
    // One row anchored on the address, one that only replies to it.
    for (const entityRef of [`contact:${visitor}`, "grievance:G-1"]) {
      const staged = await stage(message, "CONTACT_INQUIRY", { entityRef });
      await prisma.$transaction((tx) =>
        scrubMailFootprintTx(tx, { userId: randomUUID(), email: visitor }),
      );
      const callsBefore = mockInlineSend.mock.calls.length;

      const result = await attempt(staged, message, "CONTACT_INQUIRY", {
        budgetMs: 1_000,
      });

      expect(mockInlineSend.mock.calls.length).toBe(callsBefore);
      expect(result.success).toBe(false);
      // The one about the person has nothing left to send; the other only lost its reply address.
      expect((await read(staged?.id ?? "")).status).toBe(
        entityRef.startsWith("contact:") ? "DEAD_LETTER" : "PENDING",
      );
    }
  });

  it("sends nothing inline once the erasure settled the staged row", async () => {
    const domain = `erase-inline-${randomUUID()}.test`;
    const message = {
      from: "Familiarise <bookings@mail.test>",
      to: `inline@${domain}`,
      subject: "Booked",
      html: "<p>booked</p>",
    };
    const staged = await stage(message, "APPOINTMENT_BOOKED");
    await prisma.$transaction((tx) =>
      scrubMailFootprintTx(tx, { userId: randomUUID(), email: message.to }),
    );
    const callsBefore = mockInlineSend.mock.calls.length;

    const result = await attempt(staged, message, "APPOINTMENT_BOOKED", {
      budgetMs: 1_000,
    });

    expect(mockInlineSend.mock.calls.length).toBe(callsBefore);
    expect(result.success).toBe(false);
    expect((await read(staged?.id ?? "")).status).toBe("DEAD_LETTER");
  });
});

describe("the last check and the clock", () => {
  it("makes no call, and leaves no anchor, when a trial's lease runs out while its claim waits for the row", async () => {
    const row = await prisma.emailOutbox.create({
      data: {
        recipient: `wait-${randomUUID()}@mail.test`,
        subject: "Booked",
        htmlBody: "<p>booked</p>",
        emailType: "APPOINTMENT_BOOKED",
      },
      select: { id: true },
    });
    const lease = new Date(Date.now() + 700);
    await prisma.emailSendingStop.create({
      data: {
        provider: "resend",
        reason: "RATE_LIMIT",
        refusal: "rate_limit_exceeded",
        refusedAt: NOW,
        until: new Date(Date.now() - MINUTE),
        trialUntil: lease,
      },
    });
    // Another writer holds the outbox row until the lease has passed.
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EmailOutbox" WHERE "id" = ${row.id}::uuid FOR UPDATE`;
      locked();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    });
    await isLocked;

    const verdict = await confirmDispatch(
      prisma,
      lease,
      async (tx) =>
        (
          await tx.emailOutbox.updateMany({
            where: { id: row.id, firstAttemptAt: null },
            data: { firstAttemptAt: new Date() },
          })
        ).count === 1,
      { tier: "REQUIRED", count: 1 },
    );
    await holder;

    expect(verdict).toBe("closed");
    expect((await read(row.id)).firstAttemptAt).toBeNull();
  });

  it("makes the account's first refusal wait for a send being confirmed, though no row existed", async () => {
    let refusalCommitted = false;
    let refusal: Promise<unknown> = Promise.resolve();
    let seenInClaim = true;

    const verdict = await confirmDispatch(
      prisma,
      null,
      async () => {
        refusal = prisma
          .$transaction((tx) =>
            recordSendingStop(tx, {
              reason: "DAILY_QUOTA",
              refusal: "daily_quota_exceeded: reached",
              refusedAt: NOW,
              until: RESET,
            }),
          )
          .then(() => {
            refusalCommitted = true;
          });
        await new Promise((resolve) => setTimeout(resolve, 500));
        seenInClaim = refusalCommitted;
        return true;
      },
      { tier: "REQUIRED", count: 1 },
    );
    await refusal;

    expect(verdict).toBe("go");
    expect(seenInClaim).toBe(false);
    expect(await readSendingStop(prisma)).toMatchObject({ until: RESET });
  });
});

describe("a refusal recorded while an erasure holds the queue", () => {
  it("records the stop and the refused batch at once, and the erasure goes on after it", async () => {
    const domain = `order-${randomUUID()}.test`;
    const gone = `gone@${domain}`;
    const batch = await prisma.emailBatchOutbox.create({
      data: {
        idempotencyKey: `NEWSLETTER_BROADCAST/${randomUUID()}`,
        emailType: "NEWSLETTER_BROADCAST",
        payload: [
          { from: "news@mail.test", to: gone, subject: "s", html: "<p/>" },
          {
            from: "news@mail.test",
            to: `keep@${domain}`,
            subject: "s",
            html: "<p/>",
          },
        ],
        nextRetryAt: new Date(NOW.getTime() - MINUTE),
      },
      select: { id: true },
    });
    // The erased person's queued mail, which the refusal's hold moves too.
    const queued = await prisma.emailOutbox.create({
      data: {
        recipient: gone,
        subject: "Booked",
        htmlBody: "<p>booked</p>",
        emailType: "APPOINTMENT_BOOKED",
        nextRetryAt: NOW,
      },
      select: { id: true },
    });
    let queuedHeld = () => {};
    const erasureHoldsQueue = new Promise<void>(
      (resolve) => (queuedHeld = resolve),
    );
    let runEnded = () => {};
    const refusalRecorded = new Promise<void>(
      (resolve) => (runEnded = resolve),
    );
    let erasure: Promise<unknown> = Promise.resolve();
    // The batch is refused while the erasure sits between the queued rows and the batches.
    const batchSend = jest.fn(async () => {
      erasure = prisma.$transaction(
        async (tx) =>
          scrubMailFootprintTx(
            {
              newsletterMailingListMember: tx.newsletterMailingListMember,
              emailOutbox: tx.emailOutbox,
              consentArtifact: tx.consentArtifact,
              $executeRaw: tx.$executeRaw.bind(tx),
              $queryRaw: tx.$queryRaw.bind(tx),
              emailBatchOutbox: {
                ...tx.emailBatchOutbox,
                findMany: async (args: Prisma.EmailBatchOutboxFindManyArgs) => {
                  queuedHeld();
                  await refusalRecorded;
                  return tx.emailBatchOutbox.findMany(args);
                },
                updateMany: tx.emailBatchOutbox.updateMany,
              } as never,
            },
            { userId: randomUUID(), email: gone },
          ),
        { timeout: 15_000 },
      );
      erasure.catch(() => {});
      await erasureHoldsQueue;
      return refused("daily_quota_exceeded");
    });
    const store: FailedEmailStore = {
      ...scoped("@none.invalid").store,
      $transaction: (fn) => prisma.$transaction((tx) => fn(tx)),
      emailBatchOutbox: {
        findMany: (args) =>
          prisma.emailBatchOutbox.findMany({
            ...args,
            where: { AND: [args.where ?? {}, { id: batch.id }] },
          }),
        updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
      },
    };

    const run = await runEmailRetryTick({
      prisma: store,
      resend: {
        emails: { send: jest.fn() },
        batch: { send: batchSend as never },
      },
      now: () => NOW.getTime(),
    });
    runEnded();
    await erasure;

    expect(run.errors).toEqual([]);
    expect(await readSendingStop(prisma)).toMatchObject({ until: RESET });
    expect((await read(queued.id)).status).toBe("DEAD_LETTER");
    const left = await prisma.emailBatchOutbox.findUniqueOrThrow({
      where: { id: batch.id },
      select: { payload: true },
    });
    expect(JSON.stringify(left.payload)).not.toContain(gone);
  }, 30_000);
});

/** The relay's real store, limited to one batch and no single row. */
const batchStore = (batchId: string): FailedEmailStore => ({
  ...scoped("@none.invalid").store,
  $transaction: (fn) => prisma.$transaction((tx) => fn(tx)),
  emailBatchOutbox: {
    findMany: (args) =>
      prisma.emailBatchOutbox.findMany({
        ...args,
        where: { AND: [args.where ?? {}, { id: batchId }] },
      }),
    updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
  },
});

/** The Free plan set by an admin (100 a day, 3,000 a month) with `daily` already used. */
async function freePlan(daily: number) {
  await recordQuotaUsage(
    prisma,
    {
      read: false,
      plan: { daily: 100, monthly: 3_000, opsActionId: randomUUID() },
      daily: { used: daily, resetsAt: RESET },
    },
    NOW,
  );
}

describe("a stop the quota limit wrote", () => {
  const MONTH_END = new Date(NOW.getTime() + 10 * 24 * 60 * MINUTE);
  /** Resend read 100 of 100 a day ago; the plan an admin set allows 200. */
  const staleReadLimit = async () => {
    await recordQuotaUsage(
      prisma,
      {
        read: true,
        daily: { used: 0, limit: null, resetsAt: RESET },
        monthly: { used: 100, limit: 100, resetsAt: MONTH_END },
      },
      NOW,
    );
    await recordQuotaUsage(
      prisma,
      {
        read: false,
        plan: { daily: null, monthly: 200, opsActionId: randomUUID() },
      },
      NOW,
    );
    expect(await readSendingStop(prisma)).toMatchObject({ until: MONTH_END });
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { usageReadAt: new Date(NOW.getTime() - 25 * 60 * MINUTE) },
    });
  };
  const gates = async () => ({
    ordinary: (await passSendingGate(prisma, new Date(), "REQUIRED")).open,
    credential: (await passCredentialGate(prisma, async () => {})).open,
    request: !credentialMailBlocked(await readSendingStop(prisma), new Date()),
    lastCheck: await confirmDispatch(prisma, null, async () => true, {
      tier: "REQUIRED",
      count: 1,
    }),
  });

  it("is judged again by the limit in force now, at every gate; a refusal's stop is not", async () => {
    await staleReadLimit();
    expect(await gates()).toEqual({
      ordinary: true,
      credential: true,
      request: true,
      lastCheck: "go",
    });

    // The same deadline written by a refusal instead.
    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "MONTHLY_QUOTA",
        refusal: "monthly_quota_exceeded: reached",
        refusedAt: NOW,
        until: MONTH_END,
      }),
    );
    expect(await gates()).toEqual({
      ordinary: false,
      credential: false,
      request: false,
      lastCheck: "closed",
    });
  });

  it("is lifted by a run whose usage read fails, and the mail it held goes", async () => {
    await staleReadLimit();
    const domain = `stale-${randomUUID()}.test`;
    const ids = await seed(domain, [orgBooking()]);
    await prisma.emailOutbox.update({
      where: { id: ids.orgbooking },
      data: {
        nextRetryAt: MONTH_END,
        lastError: "stopped:monthly_quota: held",
      },
    });
    const { store } = scoped(domain);
    const send = jest.fn().mockImplementation(async () => accepted());

    await runEmailRetryTick({
      prisma: store,
      resend: {
        ...sender(send),
        usage: {
          get: async () => {
            throw new Error("restricted_api_key");
          },
        },
      },
      now: () => NOW.getTime() + 1,
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(
      await prisma.emailSendingStop.findUniqueOrThrow({
        where: { provider: "resend" },
        select: { until: true, limitUntil: true },
      }),
    ).toEqual({ until: null, limitUntil: null });
  });
});

// Production's sending-only key: the month's used count comes from send headers, its reset from nowhere.
describe("a month whose reset is unknown", () => {
  const HOUR = 60 * MINUTE;
  const reached = async (used: number) => {
    await recordQuotaUsage(
      prisma,
      {
        read: false,
        monthly: { used },
        plan: { daily: null, monthly: 200, opsActionId: randomUUID() },
      },
      NOW,
    );
  };
  /** One relay run at `at` whose usage read is refused; every accepted send answers with the month's count. */
  const relay = (
    store: FailedEmailStore,
    at: number,
    monthlyCount: number | null = null,
  ) => {
    const send = jest.fn().mockImplementation(async () => ({
      ...accepted(),
      headers:
        monthlyCount === null
          ? null
          : { "x-resend-monthly-quota": String(monthlyCount) },
    }));
    const run = runEmailRetryTick({
      prisma: store,
      resend: {
        ...sender(send),
        usage: {
          get: async () => {
            throw new Error("restricted_api_key");
          },
        },
      },
      now: () => at,
    });
    return run.then((result) => ({ result, calls: send.mock.calls.length }));
  };

  it("ends the stop written at 100% an hour later, whatever runs meanwhile, and the next message is the trial", async () => {
    await reached(200);
    const until = new Date(NOW.getTime() + HOUR);
    expect(await readSendingStop(prisma, NOW)).toMatchObject({ until });
    const domain = `month-${randomUUID()}.test`;
    const ids = await seed(domain, [orgBooking(), coPresenter()]);
    const { store } = scoped(domain);

    for (const minutes of [15, 30, 45]) {
      const { calls } = await relay(store, NOW.getTime() + minutes * MINUTE);
      expect(calls).toBe(0);
      expect(await readSendingStop(prisma, NOW)).toMatchObject({ until });
    }

    // The call's last check reads the database clock, so the hour is moved into its past.
    await prisma.$executeRaw`UPDATE "EmailSendingStop" SET "limitUntil" = ${new Date(Date.now() - MINUTE)}`;
    const { calls } = await relay(store, NOW.getTime() + HOUR + MINUTE, 3);

    expect(calls).toBe(2);
    expect(await readSendingStop(prisma)).toBeNull();
    expect((await read(ids.orgbooking)).status).toBe("SENT");
  });

  it("tries one held message an hour, whatever number of runs, and lets the rest go when its answer shows room", async () => {
    await reached(195);
    const domain = `month-${randomUUID()}.test`;
    await seed(domain, [
      orgBooking(),
      coPresenter(),
      { ...orgBooking(), name: "third" },
    ]);
    const { store } = scoped(domain);

    expect(await relay(store, NOW.getTime())).toMatchObject({
      calls: 0,
      result: { reserved: 3 },
    });
    /** An hour later: the count is old enough to ask again, and the held rows are due. */
    const anHourPasses = async () => {
      await prisma.$executeRaw`UPDATE "EmailSendingStop" SET "monthlyCheckedAt" = "monthlyCheckedAt" - interval '61 minutes'`;
      await rowsDue();
    };
    const rowsDue = () =>
      prisma.emailOutbox.updateMany({
        where: { recipient: { endsWith: domain }, status: "PENDING" },
        data: { nextRetryAt: NOW },
      });

    // Still past the line: one try, and the others wait another hour, however many runs come.
    await anHourPasses();
    expect(await relay(store, Date.now(), 196)).toMatchObject({
      calls: 1,
      result: { sent: 1, reserved: 2 },
    });
    await rowsDue();
    expect(await relay(store, Date.now(), 196)).toMatchObject({
      calls: 0,
      result: { reserved: 2 },
    });
    // The month has turned: the try's answer lets the other message go in the same run.
    await anHourPasses();
    expect(await relay(store, Date.now(), 3)).toMatchObject({
      calls: 2,
      result: { sent: 2, reserved: 0 },
    });
  });

  it("forgets a full count once Resend takes the hourly try and says no count, so the stop does not renew itself", async () => {
    await reached(200);
    const domain = `month-${randomUUID()}.test`;
    await seed(domain, [orgBooking(), coPresenter()]);
    const { store } = scoped(domain);
    await prisma.$executeRaw`UPDATE "EmailSendingStop" SET "limitUntil" = ${new Date(Date.now() - MINUTE)}`;

    const { calls } = await relay(store, NOW.getTime() + HOUR + MINUTE);

    expect(calls).toBe(2);
    expect(await readSendingStop(prisma)).toBeNull();
    expect(
      await prisma.emailSendingStop.findUniqueOrThrow({
        where: { provider: "resend" },
        select: { monthlyUsed: true, limitUntil: true, alertedAt: true },
      }),
    ).toEqual({ monthlyUsed: null, limitUntil: null, alertedAt: null });
  });

  it("lets one message an hour past its line, also when a refusal's short stop has just run out", async () => {
    await reached(195);
    await prisma.$executeRaw`UPDATE "EmailSendingStop" SET "monthlyCheckedAt" = "monthlyCheckedAt" - interval '61 minutes'`;
    const domain = `month-${randomUUID()}.test`;
    await seed(domain, [
      orgBooking(),
      coPresenter(),
      { ...orgBooking(), name: "third" },
    ]);
    const { store } = scoped(domain);
    expect(await relay(store, Date.now(), 196)).toMatchObject({ calls: 1 });

    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "RATE_LIMIT",
        refusal: "rate_limit_exceeded: slow down",
        refusedAt: NOW,
        until: new Date(Date.now() - 1_000),
      }),
    );
    await prisma.emailOutbox.updateMany({
      where: { recipient: { endsWith: domain }, status: "PENDING" },
      data: { nextRetryAt: NOW },
    });

    expect(await relay(store, Date.now(), 197)).toMatchObject({
      calls: 0,
      result: { reserved: 2 },
    });
  });
});

describe("a legacy batch in a month whose reset is unknown", () => {
  it("is tried once its count is an hour old, so a batch with no other mail beside it goes when the month has turned", async () => {
    await recordQuotaUsage(
      prisma,
      {
        read: false,
        monthly: { used: 120 },
        plan: { daily: null, monthly: 200, opsActionId: randomUUID() },
      },
      NOW,
    );
    const batch = await prisma.emailBatchOutbox.create({
      data: {
        idempotencyKey: `NEWSLETTER_BROADCAST/${randomUUID()}`,
        emailType: "NEWSLETTER_BROADCAST",
        payload: [
          {
            from: "news@mail.test",
            to: `r@${randomUUID()}.test`,
            subject: "s",
            html: "<p/>",
          },
        ],
        nextRetryAt: new Date(NOW.getTime() - MINUTE),
      },
      select: { id: true },
    });
    const batchSend = jest.fn().mockResolvedValue({
      data: {},
      error: null,
      headers: { "x-resend-monthly-quota": "4" },
    });
    const run = (at: number) =>
      runEmailRetryTick({
        prisma: batchStore(batch.id),
        resend: { emails: { send: jest.fn() }, batch: { send: batchSend } },
        now: () => at,
      });

    expect(await run(NOW.getTime())).toMatchObject({
      batchesSent: 0,
      reserved: 1,
    });
    expect(await run(NOW.getTime() + 61 * MINUTE)).toMatchObject({
      batchesSent: 1,
    });
    expect(batchSend).toHaveBeenCalledTimes(1);
  });
});

describe("a refusal while another writer holds an unrelated queued row", () => {
  /** Holds one queued row's lock until released, longer than any transaction may wait. */
  async function holding(id: string) {
    let locked = () => {};
    let release = () => {};
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "EmailOutbox" WHERE "id" = ${id}::uuid FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 25_000 },
    );
    await isLocked;
    return async () => {
      release();
      await holder;
    };
  }

  it.each(["the relay", "an inline send"])(
    "keeps the stop and the refused message's outcome, and moves the rows it can: %s",
    async (path) => {
      const domain = `contended-${randomUUID()}.test`;
      const ids = await seed(domain, [
        { ...orgBooking(), name: "contended", dueMinutesAgo: -5 },
        { ...orgBooking(), name: "free", dueMinutesAgo: -5 },
      ]);
      const release = await holding(ids.contended);
      const message = {
        from: "Familiarise <bookings@mail.test>",
        to: `refused@${domain}`,
        subject: "Booked",
        html: "<p>booked</p>",
      };
      const staged = await stage(message, "APPOINTMENT_BOOKED");
      const id = staged?.id ?? "";
      try {
        if (path === "the relay") {
          await prisma.emailOutbox.update({
            where: { id },
            data: { nextRetryAt: new Date(NOW.getTime() - MINUTE) },
          });
          await runEmailRetryTick({
            prisma: {
              ...scoped(`refused@${domain}`).store,
              $transaction: (fn) => prisma.$transaction((tx) => fn(tx)),
            },
            resend: sender(
              jest.fn().mockResolvedValue(refused("daily_quota_exceeded")),
            ),
            now: () => NOW.getTime(),
          });
        } else {
          mockInlineSend.mockResolvedValueOnce(refused("daily_quota_exceeded"));
          await attempt(staged, message, "APPOINTMENT_BOOKED", {
            budgetMs: 1_000,
          });
        }
        expect(await readSendingStop(prisma)).toMatchObject({
          reason: "DAILY_QUOTA",
          until: RESET,
        });
        expect(await read(id)).toMatchObject({
          status: "RETRY",
          firstAttemptAt: null,
          nextRetryAt: RESET,
        });
        expect((await read(ids.free)).nextRetryAt).toEqual(RESET);
      } finally {
        await release();
      }
    },
    30_000,
  );
});

describe("a refusal while a stop the quota limit wrote holds", () => {
  const MONTH_RESET = new Date(NOW.getTime() + 10 * 24 * 60 * MINUTE);
  const setPlan = (monthly: number) =>
    recordQuotaUsage(
      prisma,
      {
        read: false,
        plan: { daily: null, monthly, opsActionId: randomUUID() },
      },
      NOW,
    );
  const shortRefusal = (until: Date) =>
    prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "RATE_LIMIT",
        refusal: "rate_limit_exceeded: slow down",
        refusedAt: NOW,
        until,
      }),
    );

  it("keeps the two deadlines apart: a raised limit lifts its own, and the refusal's runs its short course", async () => {
    await setPlan(200);
    await recordQuotaUsage(
      prisma,
      { read: false, monthly: { used: 200, resetsAt: MONTH_RESET } },
      NOW,
    );
    const pause = new Date(NOW.getTime() + 2 * MINUTE);
    await shortRefusal(pause);
    expect(await readSendingStop(prisma, NOW)).toMatchObject({
      reason: "MONTHLY_QUOTA",
      until: MONTH_RESET,
    });

    await setPlan(1_000);

    expect(await readSendingStop(prisma, NOW)).toMatchObject({
      reason: "RATE_LIMIT",
      until: pause,
    });
    const after = new Date(pause.getTime() + 1_000);
    expect(await passSendingGate(prisma, after, "REQUIRED")).toMatchObject({
      open: true,
    });
  });

  it("keeps the limit's stop when the limit is lowered while a trial for the refusal is in flight", async () => {
    await setPlan(1_000);
    await recordQuotaUsage(
      prisma,
      {
        read: true,
        monthly: { used: 200, limit: 200, resetsAt: MONTH_RESET },
      },
      NOW,
    );
    // The read is a day old, so the plan's 1,000 is in force: only the refusal's stop is left, and it has run out.
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { usageReadAt: new Date(NOW.getTime() - 25 * 60 * MINUTE) },
    });
    await shortRefusal(new Date(Date.now() - 1_000));
    mockInlineSend.mockImplementationOnce(async () => {
      await setPlan(200);
      return accepted();
    });
    const message = {
      from: "Familiarise <bookings@mail.test>",
      to: `trial@${randomUUID()}.test`,
      subject: "Booked",
      html: "<p>booked</p>",
    };

    const sent = await attempt(
      await stage(message, "APPOINTMENT_BOOKED"),
      message,
      "APPOINTMENT_BOOKED",
      { budgetMs: 1_000 },
    );

    expect(sent.success).toBe(true);
    expect(await readSendingStop(prisma)).toMatchObject({
      reason: "MONTHLY_QUOTA",
      until: MONTH_RESET,
    });
    expect(
      await prisma.emailSendingStop.findUniqueOrThrow({
        where: { provider: "resend" },
        select: { until: true, trialUntil: true },
      }),
    ).toEqual({ until: null, trialUntil: null });
  });
});

describe("what a send counts against the quota", () => {
  it("takes a usage read's count as it is, also below a count recorded before it", async () => {
    await recordQuotaUsage(prisma, freeRead(40), NOW);
    await recordQuotaUsage(
      prisma,
      { read: false, daily: { used: 97, resetsAt: RESET } },
      NOW,
    );
    const corrected = await recordQuotaUsage(prisma, freeRead(60), NOW);
    expect(corrected.usage.daily.used).toBe(60);
  });

  it("counts an accepted send whose answer carries no quota headers, so the next one is held at its line", async () => {
    await freePlan(94);
    const message = {
      from: "Familiarise <bookings@mail.test>",
      to: `count@${randomUUID()}.test`,
      subject: "Booked",
      html: "<p>booked</p>",
    };
    const send = async () =>
      attempt(
        await stage(message, "APPOINTMENT_BOOKED"),
        message,
        "APPOINTMENT_BOOKED",
        { budgetMs: 1_000 },
      );
    mockInlineSend.mockImplementation(async () => accepted());
    const before = mockInlineSend.mock.calls.length;

    expect((await send()).success).toBe(true);
    expect((await send()).success).toBe(false);
    expect(mockInlineSend.mock.calls.length).toBe(before + 1);
    expect(
      await prisma.emailSendingStop.findUniqueOrThrow({
        where: { provider: "resend" },
        select: { dailyUsed: true, monthlyUsed: true },
      }),
    ).toEqual({ dailyUsed: 95, monthlyUsed: null });
  });

  it("judges a batch with its own size, at the gate and at the last check", async () => {
    // Campaigns stop at 50 of 100: 48 used leaves room for two.
    await freePlan(48);
    const batchOf = (count: number) => ({ tier: "CAMPAIGN" as const, count });
    const check = (count: number) =>
      confirmDispatch(prisma, null, async () => true, batchOf(count));
    expect([await check(2), await check(3)]).toEqual(["go", "closed"]);

    const domain = `size-${randomUUID()}.test`;
    const batch = await prisma.emailBatchOutbox.create({
      data: {
        idempotencyKey: `NEWSLETTER_BROADCAST/${randomUUID()}`,
        emailType: "NEWSLETTER_BROADCAST",
        payload: [1, 2, 3].map((n) => ({
          from: "news@mail.test",
          to: `r${n}@${domain}`,
          subject: "s",
          html: "<p/>",
        })),
        nextRetryAt: new Date(NOW.getTime() - MINUTE),
      },
      select: { id: true },
    });
    const batchSend = jest
      .fn()
      .mockResolvedValue({ data: {}, error: null, headers: null });
    const run = () =>
      runEmailRetryTick({
        prisma: {
          ...scoped("@none.invalid").store,
          $transaction: (fn) => prisma.$transaction((tx) => fn(tx)),
          emailBatchOutbox: {
            findMany: (args) =>
              prisma.emailBatchOutbox.findMany({
                ...args,
                where: { AND: [args.where ?? {}, { id: batch.id }] },
              }),
            updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
          },
        },
        resend: { emails: { send: jest.fn() }, batch: { send: batchSend } },
        now: () => NOW.getTime(),
      });
    expect(await run()).toMatchObject({ batchesSent: 0, reserved: 1 });
    expect(batchSend).not.toHaveBeenCalled();

    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { dailyUsed: 47 },
    });
    await prisma.emailBatchOutbox.update({
      where: { id: batch.id },
      data: { nextRetryAt: new Date(NOW.getTime() - MINUTE) },
    });
    expect(await run()).toMatchObject({ batchesSent: 1 });
    // All three are counted, though the answer carried no headers.
    expect(
      await prisma.emailSendingStop.findUniqueOrThrow({
        where: { provider: "resend" },
        select: { dailyUsed: true },
      }),
    ).toEqual({ dailyUsed: 50 });
  });
});

describe("a credential email Resend refused", () => {
  const rateLimited = () => ({
    ...refused("rate_limit_exceeded"),
    headers: { "retry-after": "1" },
  });
  const stopLands = () =>
    prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "DAILY_QUOTA",
        refusal: "daily_quota_exceeded: reached",
        refusedAt: new Date(),
        until: RESET,
      }),
    );
  const suppressionLands = (email: string) =>
    prisma.emailSuppression.create({ data: { email, reason: "COMPLAINT" } });

  it.each([
    ["a quota", "stopped:", async () => refused("daily_quota_exceeded"), false],
    [
      "a pause, and the address is suppressed before the retry",
      "suppressed:",
      async (to: string) => {
        await suppressionLands(to);
        return rateLimited();
      },
      false,
    ],
    [
      "a pause, and sending stops before the retry",
      "stopped:",
      async () => {
        await stopLands();
        return rateLimited();
      },
      false,
    ],
    [
      "nothing: the call timed out and sending stops before the retry",
      "review:delivery_unconfirmed",
      async () => {
        await stopLands();
        throw new DOMException("aborted", "AbortError");
      },
      true,
    ],
  ] as const)(
    "keeps its first-attempt mark only while Resend may have taken it: refused for %s",
    async (_, lastError, answer, marked) => {
      const message = {
        from: "Familiarise <bookings@mail.test>",
        to: `invitee@${randomUUID()}.test`,
        subject: "Join",
        html: "<p>join</p>",
      };
      mockInlineSend.mockImplementationOnce(() => answer(message.to));
      const before = mockInlineSend.mock.calls.length;
      const staged = await stage(message, "ORG_INVITATION");

      await attempt(staged, message, "ORG_INVITATION", { budgetMs: 1_000 });

      expect(mockInlineSend.mock.calls.length).toBe(before + 1);
      const row = await read(staged!.id);
      expect(row).toMatchObject({ status: "DEAD_LETTER" });
      expect(row.lastError).toMatch(new RegExp(`^${lastError}`));
      expect(row.firstAttemptAt !== null).toBe(marked);
    },
  );
});

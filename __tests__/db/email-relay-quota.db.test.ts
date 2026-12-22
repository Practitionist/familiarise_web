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
  admitSignInMail,
  releaseSignInSlot,
} from "../../lib/email/sign-in-slot";
import {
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
  credentialMailBlocked,
  endSendingStop,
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

  it("sends support nothing from the copy it read once the erasure redacted a contact form row it does not settle", async () => {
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
    expect((await read(row.id)).status).toBe("PENDING");

    // The redacted row is a copy of its own: the next run sends that one.
    await runEmailRetryTick({
      prisma: erasingAtGate({ rowId: row.id }, "nobody@erase.test"),
      resend: sender(send),
      now: () => NOW.getTime(),
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0][0])).not.toMatch(
      /my story|visitor@/,
    );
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

  it("sends nothing inline from a copy the erasure redacted without settling its row", async () => {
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
      expect((await read(staged?.id ?? "")).status).toBe("PENDING");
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

describe("sign-in slots", () => {
  // The Free day, set by an admin: 100, with `used` already recorded.
  const freeDay = async (used: number) => {
    await recordQuotaUsage(
      prisma,
      {
        read: false,
        plan: { daily: 100, monthly: 3_000, opsActionId: randomUUID() },
      },
      NOW,
    );
    await recordQuotaUsage(
      prisma,
      { read: false, daily: { used, resetsAt: RESET } },
      NOW,
    );
  };
  const slots = async () =>
    (
      await prisma.emailSendingStop.findUniqueOrThrow({
        where: { provider: "resend" },
        select: { signInSlots: true },
      })
    ).signInSlots;

  it("admits exactly one of two requests racing for the last slot", async () => {
    await freeDay(99);

    const answers = await Promise.all([
      admitSignInMail(prisma, randomUUID()),
      admitSignInMail(prisma, randomUUID()),
    ]);

    expect(answers.filter((a) => a.admitted)).toHaveLength(1);
    expect(answers.find((a) => !a.admitted)).toMatchObject({
      notice: { reason: "DAILY_QUOTA", until: RESET.toISOString() },
    });
  });

  it("frees a slot left behind once it expires, with no sweeper, and takes nothing with no limit known", async () => {
    await freeDay(99);
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: {
        signInSlots: { lost: new Date(Date.now() - 1_000).toISOString() },
      },
    });

    expect((await admitSignInMail(prisma, randomUUID())).admitted).toBe(true);
    expect(Object.keys((await slots()) as object)).not.toContain("lost");

    await prisma.emailSendingStop.deleteMany();
    expect(await admitSignInMail(prisma, randomUUID())).toEqual({
      admitted: true,
      slot: null,
    });
  });

  it("counts a held slot against the lower tiers' lines, and gives it back on release", async () => {
    await freeDay(94);
    const admission = await admitSignInMail(prisma, randomUUID());
    if (!admission.admitted || !admission.slot) throw new Error("no slot");

    // 94 sent and 1 held is 95 of 100: required mail waits, so it cannot eat the held slot.
    expect(await passSendingGate(prisma, NOW, "REQUIRED")).toMatchObject({
      open: false,
      reserve: { tier: "REQUIRED" },
    });
    await releaseSignInSlot(prisma, admission.slot);
    expect(await passSendingGate(prisma, NOW, "REQUIRED")).toMatchObject({
      open: true,
    });
  });

  it("sends the mail of an admitted request through a stop the limit wrote since, never through a refusal's", async () => {
    await freeDay(99);
    const admission = await admitSignInMail(prisma, randomUUID());
    if (!admission.admitted || !admission.slot) throw new Error("no slot");
    // Another send reaches the limit: the statement writes the stop at 100%.
    await recordQuotaUsage(
      prisma,
      { read: false, daily: { used: 100, resetsAt: RESET } },
      NOW,
    );
    expect(await readSendingStop(prisma)).toMatchObject({ fromLimit: true });
    const domain = `slot-${randomUUID()}.test`;
    const message = {
      from: "Familiarise <security@mail.test>",
      to: `reset@${domain}`,
      subject: "Reset",
      html: "<p>reset</p>",
    };
    mockInlineSend.mockResolvedValue({
      data: { id: `re-${randomUUID()}` },
      error: null,
      headers: null,
    });
    const before = mockInlineSend.mock.calls.length;

    const unreserved = await attempt(
      await stage(message, "PASSWORD_RESET"),
      message,
      "PASSWORD_RESET",
      { budgetMs: 1_000 },
    );
    const reserved = await attempt(
      await stage(message, "PASSWORD_RESET"),
      message,
      "PASSWORD_RESET",
      { budgetMs: 1_000, signInSlot: admission.slot },
    );

    expect(unreserved.success).toBe(false);
    expect(reserved.success).toBe(true);
    expect(mockInlineSend.mock.calls.length).toBe(before + 1);

    // Resend refuses: that stop closes even a reserved send.
    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "DAILY_QUOTA",
        refusal: "daily_quota_exceeded: reached",
        refusedAt: NOW,
        until: RESET,
      }),
    );
    const again = await admitSignInMail(prisma, null);
    expect(again.admitted).toBe(false);
    const refused = await attempt(
      await stage(message, "PASSWORD_RESET"),
      message,
      "PASSWORD_RESET",
      { budgetMs: 1_000, signInSlot: admission.slot },
    );
    expect(refused.success).toBe(false);
    expect(mockInlineSend.mock.calls.length).toBe(before + 1);
  });

  it("frees a slot only once its send's usage is recorded, so the same room is not given twice", async () => {
    await freeDay(98);
    const message = {
      from: "Familiarise <security@mail.test>",
      to: `reset@slot-${randomUUID()}.test`,
      subject: "Reset",
      html: "<p>reset</p>",
    };
    const send = async (headers: Record<string, string> | null) => {
      const admission = await admitSignInMail(prisma, randomUUID());
      if (!admission.admitted || !admission.slot) throw new Error("no slot");
      mockInlineSend.mockResolvedValueOnce({
        data: { id: `re-${randomUUID()}` },
        error: null,
        headers,
      });
      const result = await attempt(
        await stage(message, "PASSWORD_RESET"),
        message,
        "PASSWORD_RESET",
        { budgetMs: 1_000, signInSlot: admission.slot },
      );
      expect(result.success).toBe(true);
      await releaseSignInSlot(prisma, admission.slot);
    };

    // 99 of 100 recorded from the answer: its slot is free, and the last one can be taken.
    await send({ "x-resend-daily-quota": "99" });
    expect(await slots()).toEqual({});
    // The answer carries no counts: 99 is stale, so the slot keeps standing for the mail that went out.
    await send(null);
    expect((await admitSignInMail(prisma, randomUUID())).admitted).toBe(false);
  });
});

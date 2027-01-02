/**
 * @vitest-environment node
 */

/**
 * #1298 — the send core. Pins the four facts that made prod email silently
 * dead: a missing key must dead-letter (not early-return), the idempotency key
 * the worker derives from a stored row must equal the sender's, a terminal
 * Resend error must classify as such, and an expired link must not replay.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockSend = vi.hoisted(() => vi.fn());
const mockCreate = vi.hoisted(() => vi.fn());
const mockUpdate = vi.hoisted(() => vi.fn());
const mockUpdateMany = vi.hoisted(() => vi.fn());
const mockFindSuppression = vi.hoisted(() => vi.fn());
const mockPolicyUser = vi.hoisted(() => vi.fn());
const mockCaptureException = vi.hoisted(() => vi.fn());
const mockCaptureMessage = vi.hoisted(() => vi.fn());
const mockQueryRaw = vi.hoisted(() => vi.fn());

vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(function () {
    return {
      emails: { send: (...args: unknown[]) => mockSend(...args) },
    };
  }),
}));

const mockTxUpdate = vi.hoisted(() => vi.fn());
const mockStop: { store: ReturnType<typeof fakeStopStore> | null } = vi.hoisted(
  () => ({
    store: null,
  }),
);
const mockStopTable = vi.hoisted(() => () => mockStop.store?.emailSendingStop);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: (...args: unknown[]) => mockPolicyUser(...args) },
    emailOutbox: {
      create: (...args: unknown[]) => mockCreate(...args),
      // A write filtered on status is a settle; an unfiltered one is the anchor stamp.
      updateMany: (args: { where?: { status?: unknown } }) =>
        args.where?.status ? mockUpdate(args) : mockUpdateMany(args),
    },
    emailSuppression: {
      findUnique: (...args: unknown[]) => mockFindSuppression(...args),
    },
    // A send's quota headers are recorded outside any transaction.
    $queryRaw: (...args: unknown[]) => mockQueryRaw(...args),
    // Reads, the trial's claim, release and end; a stop is only ever recorded inside a transaction.
    emailSendingStop: {
      findUnique: async () => (await mockStopTable()?.findUnique()) ?? null,
      updateMany: (args: never) => mockStopTable()?.updateMany(args),
    },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        // The anchor before a call (filtered on not settled) is a stamp; the stop's writes are the transaction's own.
        emailOutbox: {
          updateMany: (args: { where?: { NOT?: unknown } }) =>
            args.where?.NOT ? mockUpdateMany(args) : mockTxUpdate(args),
        },
        $queryRaw: (sql: TemplateStringsArray, ...values: unknown[]) =>
          mockStop.store?.$queryRaw(sql, ...values),
      }),
  },
}));

vi.mock("../../lib/email/render", () => ({
  renderEmail: async () => ({ html: "<p>set-password</p>", text: "" }),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  metrics: undefined,
  startSpan: undefined,
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

import { createElement } from "react";
import { SUPPORT_EMAIL } from "@/lib/company";
import { runEmailRetryTick } from "@/jobs/email/retry-failed-emails";
import {
  sendContactInquiryEmail,
  attemptStagedEmail,
  prepareNewsletterWelcomeEmail,
  stageNewsletterWelcomeEmail,
} from "@/lib/email";
import {
  attempt,
  deliver,
  stage,
  type RenderedEmail,
} from "@/lib/email/deliver";
import { idempotencyKeyFor } from "@/lib/email/idempotency";
import {
  attemptStaged,
  prepareRecipientEmails,
} from "@/lib/email/send-to-recipients";
import {
  buildEmailUnsubscribeUrl,
  listUnsubscribeHeaders,
} from "@/lib/email/unsubscribe";
import { campaignMessage } from "@/lib/newsletter/campaign-message";
import { buildUnsubscribeUrl } from "@/lib/newsletter/tokens";
import {
  credentialMailBlocked,
  readSendingStop,
  recordSendingStop,
} from "@/lib/email/sending-stop";
import prisma from "@/lib/prisma";
import {
  OUTBOX_T0,
  createStatefulOutboxStore,
  makeFailedEmail,
  makeRelaySender,
} from "../fixtures/email-outbox-store";
import {
  dailyStop,
  fakeStopStore,
  type FakeStop,
} from "../fixtures/sending-stop-store";

/** An inline settle: only while unsettled and before the relay spent an attempt on the row. */
const inline = (id: string) => ({
  id,
  status: { in: ["PENDING", "RETRY"] },
  attempts: 0,
});

const message: RenderedEmail = {
  from: "Familiarise <onboarding@mail.familiarisenow.com>",
  to: "user@example.com",
  subject: "Welcome to Familiarise!",
  html: "<p>token=abc</p>",
  text: "token=abc",
};

const OLD_KEY = process.env.RESEND_API_KEY;
beforeEach(() => {
  mockFindSuppression.mockResolvedValue(null);
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockTxUpdate.mockResolvedValue({ count: 1 });
  mockStop.store = fakeStopStore();
});
afterEach(() => {
  if (OLD_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = OLD_KEY;
  vi.clearAllMocks();
});

describe("deliver — missing key (#1298 Fix 3)", () => {
  it("dead-letters the message instead of returning early", async () => {
    delete process.env.RESEND_API_KEY;
    mockCreate.mockResolvedValue({ id: "fe-1" });
    mockUpdate.mockResolvedValue({});

    const result = await deliver(message, "WELCOME");

    expect(result.success).toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
    // #1654 — the row is staged BEFORE the send, then annotated with the cause.
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const data = mockCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({
      recipient: "user@example.com",
      emailType: "WELCOME",
      status: "PENDING",
      htmlBody: "<p>token=abc</p>",
      textBody: "token=abc",
      // Every transactional message gets a real Reply-To.
      replyTo: SUPPORT_EMAIL,
    });
    expect(mockUpdate.mock.calls[0][0].data.lastError).toContain(
      "not configured",
    );
    // A missing key stays PENDING: the row replays once the key exists.
    expect(mockUpdate.mock.calls[0][0].data.status).toBeUndefined();
    // Resend never saw the key, so the replay window is not started.
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-send-terminal", "not_configured"],
    });
  });
});

describe("stage + attempt (#1654)", () => {
  beforeEach(() => {
    process.env.RESEND_API_KEY = "re_test";
    mockUpdate.mockResolvedValue({});
  });

  it("stages inside the caller's transaction, then a successful attempt marks SENT with the Resend id", async () => {
    const txCreate = vi.fn().mockResolvedValue({ id: "fe-tx" });
    const tx = {
      emailOutbox: { create: txCreate },
      // #1647 — the suppression read goes through the same transaction.
      emailSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
    } as never;
    mockSend.mockResolvedValue({
      data: { id: "re-123" },
      error: null,
      headers: null,
    });

    const staged = await stage(message, "PAYMENT_SUCCESS", {
      tx,
      entityRef: "payment:pay-1",
    });
    expect(staged).toEqual({
      id: "fe-tx",
      idempotencyKey: idempotencyKeyFor(message, "PAYMENT_SUCCESS", "fe-tx"),
    });
    // The row went through the transaction, not the global client.
    expect(txCreate.mock.calls[0][0].data).toMatchObject({
      status: "PENDING",
      lastError: null,
      entityRef: "payment:pay-1",
    });
    expect(mockCreate).not.toHaveBeenCalled();

    const result = await attempt(staged, message, "PAYMENT_SUCCESS", {
      budgetMs: 3_000,
    });
    expect(result.success).toBe(true);
    // The send carries the staged key and an abort signal under the budget.
    const options = mockSend.mock.calls[0][1];
    expect(options.idempotencyKey).toBe(staged?.idempotencyKey);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(mockUpdate).toHaveBeenCalledWith({
      where: inline("fe-tx"),
      data: expect.objectContaining({
        status: "SENT",
        resendId: "re-123",
        lastError: null,
      }),
    });
  });

  it("leaves the row PENDING and untouched on a timeout, without paging", async () => {
    mockSend.mockRejectedValue(
      new DOMException("The operation was aborted", "AbortError"),
    );

    const result = await attempt(
      { id: "fe-2", idempotencyKey: "k" },
      message,
      "WELCOME",
      { budgetMs: 10 },
    );

    expect(result).toMatchObject({ success: false, staged: true });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("dead-letters the row on a terminal error and returns its kind without paging", async () => {
    mockSend.mockResolvedValue({
      data: null,
      error: { message: "API key is invalid", name: "validation_error" },
      headers: null,
    });

    const result = await attempt(
      { id: "fe-3", idempotencyKey: "k" },
      message,
      "WELCOME",
      { budgetMs: 3_000 },
    );

    expect(result).toMatchObject({
      success: false,
      failure: { kind: "terminal:invalid_api_key" },
    });
    expect(mockUpdate).toHaveBeenCalledWith({
      where: inline("fe-3"),
      data: {
        status: "DEAD_LETTER",
        lastError: "validation_error: API key is invalid",
      },
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["daily_quota_exceeded", "quota_daily", "DAILY_QUOTA", "daily"],
    ["monthly_quota_exceeded", "quota_monthly", "MONTHLY_QUOTA", "monthly"],
  ])(
    "writes the stop for %s with the refused row's outcome in one transaction, and deliver() reports once",
    async (name, kind, reason, period) => {
      mockCreate.mockResolvedValue({ id: "fe-q" });
      mockSend.mockResolvedValue({
        data: null,
        error: { name, statusCode: 429, message: "quota reached" },
        headers: null,
      });

      const result = await deliver(message, "APPOINTMENT_BOOKED");

      const stop = mockStop.store?.current();
      expect(stop).toMatchObject({ reason, refusal: `${name}: quota reached` });
      expect(result).toMatchObject({ success: false, failure: { kind } });
      const [row, queued] = mockTxUpdate.mock.calls.map(([args]) => args);
      expect(row).toEqual({
        where: inline("fe-q"),
        data: {
          status: "RETRY",
          nextRetryAt: stop?.until,
          lastError: `stopped:${reason.toLowerCase()}: ${name}: quota reached`,
          firstAttemptAt: null,
        },
      });
      // Mail queued behind it waits for the same deadline, so none of it reads as overdue.
      expect(queued.data).toEqual({ nextRetryAt: stop?.until });
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
        fingerprint: ["email-quota", period],
      });
    },
  );
});

describe("quota reserves", () => {
  const midnight = () => {
    const now = new Date();
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    );
  };
  beforeEach(() => {
    process.env.RESEND_API_KEY = "re_test";
    mockUpdate.mockResolvedValue({ count: 1 });
    mockQueryRaw.mockResolvedValue([]);
    mockPolicyUser.mockResolvedValue({
      email: "user@example.com",
      erasedAt: null,
      notificationPreferences: null,
    });
  });

  it("holds mail a person can switch off at 80% of the day, without a call, until the reset; required mail still goes", async () => {
    const reset = midnight();
    mockStop.store = fakeStopStore(null, {
      dailyUsed: 80,
      dailyLimit: 100,
      dailyResetsAt: reset,
    });
    mockSend.mockResolvedValue({
      data: { id: "re-1" },
      error: null,
      headers: null,
    });

    const optional = await attempt(
      { id: "fe-o", idempotencyKey: "k1" },
      {
        ...message,
        deliveryPolicy: { userId: "user-1", category: "APPOINTMENTS" },
      },
      "APPOINTMENT_BOOKED",
      { budgetMs: 3_000 },
    );
    const required = await attempt(
      { id: "fe-r", idempotencyKey: "k2" },
      message,
      "PAYMENT_SUCCESS",
      { budgetMs: 3_000 },
    );

    expect(optional).toMatchObject({ success: false, staged: true });
    expect(optional).not.toHaveProperty("failure");
    expect(required.success).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0]).toEqual({
      where: inline("fe-o"),
      data: {
        nextRetryAt: new Date(reset.getTime() + 1_000),
        lastError: "reserved:optional: daily quota 80 of 100 used",
      },
    });
  });

  it("records the quota counts a send response carries", async () => {
    mockSend.mockResolvedValue({
      data: { id: "re-2" },
      error: null,
      headers: {
        "x-resend-daily-quota": "42",
        "x-resend-monthly-quota": "900",
      },
    });

    await attempt(
      { id: "fe-q", idempotencyKey: "k3" },
      message,
      "PAYMENT_SUCCESS",
      { budgetMs: 3_000 },
    );

    // The statement's parameters, nested fragments included.
    const flat = (value: unknown): unknown[] =>
      typeof value === "object" &&
      value !== null &&
      "values" in value &&
      Array.isArray(value.values)
        ? value.values.flatMap(flat)
        : [value];
    const values = mockQueryRaw.mock.calls.flatMap(([, ...rest]) =>
      rest.flatMap(flat),
    );
    expect(values).toEqual(expect.arrayContaining([42, 900]));
  });

  it("reports a fan-out once when one send crosses a quota line and another fails", async () => {
    // The recording says this answer was the first to cross the day's first line.
    mockQueryRaw.mockResolvedValueOnce([
      {
        dailyUsed: 50,
        dailyLimit: 100,
        dailyResetsAt: midnight(),
        monthlyUsed: null,
        monthlyLimit: null,
        monthlyResetsAt: null,
        reason: null,
        refusal: null,
        refusedAt: null,
        until: null,
        trialUntil: null,
        limitReason: null,
        limitUntil: null,
        monthlyCheckedAt: null,
        dailyReadLimit: null,
        monthlyReadLimit: null,
        dailyPlanLimit: 100,
        monthlyPlanLimit: null,
        usageReadAt: null,
        dailyCrossed: true,
        monthlyCrossed: false,
        stopAlert: false,
      },
    ]);
    mockSend
      .mockResolvedValueOnce({
        data: { id: "re-50" },
        error: null,
        headers: { "x-resend-daily-quota": "50" },
      })
      .mockResolvedValueOnce({
        data: null,
        error: {
          name: "invalid_api_key",
          statusCode: 403,
          message: "API key is invalid",
        },
        headers: null,
      });

    await attemptStaged(
      [1, 2].map((n) => ({
        staged: { id: `fe-${n}`, idempotencyKey: `k${n}` },
        message,
      })),
      "PAYMENT_SUCCESS",
      3_000,
    );

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockCaptureMessage.mock.calls[0])).toMatch(
      /invalid_api_key.*daily quota 50 of 100/,
    );
  });
});

describe("while sending is stopped", () => {
  const ahead = () => new Date(Date.now() + 3_600_000);
  beforeEach(() => {
    process.env.RESEND_API_KEY = "re_test";
    mockUpdate.mockResolvedValue({ count: 1 });
  });

  it("makes no Resend call: other mail waits for the deadline, and a code or link is recorded as not sent", async () => {
    const until = ahead();
    mockStop.store = fakeStopStore(dailyStop(until));

    const held = await attempt(
      { id: "fe-h", idempotencyKey: "k1" },
      message,
      "APPOINTMENT_BOOKED",
      { budgetMs: 3_000 },
    );
    const code = await attempt(
      { id: "fe-c", idempotencyKey: "k2" },
      message,
      "EMAIL_VERIFICATION",
      { budgetMs: 3_000 },
    );

    expect(mockSend).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(held).toMatchObject({ success: false, staged: true });
    expect(held).not.toHaveProperty("failure");
    expect(code).not.toHaveProperty("failure");
    const stopped = expect.stringMatching(/^stopped:daily_quota: /);
    expect(mockUpdate.mock.calls.map(([args]) => args)).toEqual([
      {
        where: inline("fe-h"),
        data: { nextRetryAt: until, lastError: stopped },
      },
      {
        where: inline("fe-c"),
        data: { status: "DEAD_LETTER", lastError: stopped },
      },
    ]);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it("claims the one trial send once the deadline has passed, and its success ends the stop", async () => {
    const store = fakeStopStore(dailyStop(new Date(Date.now() - 1_000)));
    mockStop.store = store;
    mockQueryRaw.mockImplementationOnce((sql, ...values) =>
      store.$queryRaw(sql, ...values),
    );
    mockSend.mockResolvedValue({
      data: { id: "re-trial" },
      error: null,
      headers: null,
    });

    const result = await attempt(
      { id: "fe-t", idempotencyKey: "k" },
      message,
      "APPOINTMENT_BOOKED",
      { budgetMs: 3_000 },
    );

    expect(result.success).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    // The claim; the recording of the accepted send ends the stop.
    expect(mockStop.store.emailSendingStop.updateMany).toHaveBeenCalledTimes(1);
    expect(mockStop.store.current()).toBeNull();
  });
});

describe("a trial claimed for a send that is never made", () => {
  it("is released when the anchor cannot be written, so the next sender can make the trial", async () => {
    process.env.RESEND_API_KEY = "re_test";
    mockUpdate.mockResolvedValue({ count: 1 });
    mockStop.store = fakeStopStore(dailyStop(new Date(Date.now() - 1_000)));
    mockUpdateMany.mockRejectedValueOnce(new Error("connection lost"));

    await attempt(
      { id: "fe-a", idempotencyKey: "k" },
      message,
      "APPOINTMENT_BOOKED",
      { budgetMs: 3_000 },
    );

    expect(mockSend).not.toHaveBeenCalled();
    expect(mockStop.store.current()).toMatchObject({ trialUntil: null });
  });
});

describe("a failed staging write", () => {
  it("is reported once by deliver(), and never by stage() for a caller that reports once per run", async () => {
    delete process.env.RESEND_API_KEY;
    mockCreate.mockRejectedValue(new Error("connection lost"));

    expect(await stage(message, "WELCOME", { quiet: true })).toBeNull();
    expect(mockCaptureException).not.toHaveBeenCalled();
    await deliver(message, "WELCOME");

    expect(
      mockCaptureException.mock.calls.length +
        mockCaptureMessage.mock.calls.length,
    ).toBe(1);
  });
});

describe("suppressed recipient (#1647)", () => {
  it("dead-letters the row at stage time and never calls Resend", async () => {
    process.env.RESEND_API_KEY = "re_test";
    mockFindSuppression.mockResolvedValue({
      email: "user@example.com",
      reason: "HARD_BOUNCE",
    });
    mockCreate.mockResolvedValue({ id: "fe-s" });

    const result = await deliver(message, "WELCOME");

    expect(result).toMatchObject({ success: false, staged: true });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockCreate.mock.calls[0][0].data).toMatchObject({
      status: "DEAD_LETTER",
      lastError: "suppressed:HARD_BOUNCE",
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });
});

describe("idempotencyKeyFor", () => {
  it("is stable for identical content and differs when the html differs", () => {
    const a = idempotencyKeyFor(message, "WELCOME");
    const b = idempotencyKeyFor({ ...message }, "WELCOME");
    const c = idempotencyKeyFor(
      { ...message, html: "<p>token=xyz</p>" },
      "WELCOME",
    );
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^WELCOME\/[0-9a-f]{48}$/);
    expect(a.length).toBeLessThanOrEqual(256);
  });

  it("gives the worker the same key from the stored row that the sender used", async () => {
    process.env.RESEND_API_KEY = "re_test";
    mockSend.mockResolvedValue({
      data: null,
      error: { message: "rate_limited", name: "rate_limit_exceeded" },
      headers: null,
    });
    mockCreate.mockResolvedValue({ id: "fe-1" });
    mockUpdate.mockResolvedValue({});

    await deliver(message, "WELCOME");

    const senderKey = mockSend.mock.calls[0][1].idempotencyKey;
    const row = mockCreate.mock.calls[0][0].data;
    const workerKey = idempotencyKeyFor(
      { to: row.recipient, subject: row.subject, html: row.htmlBody },
      row.emailType,
      "fe-1",
    );
    expect(workerKey).toBe(senderKey);
    // A rate limit is no failure to page: the row is durable and the relay sends it.
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });
});

describe("credential emails", () => {
  it.each(["EMAIL_VERIFICATION", "TWO_FACTOR_RECOVERY", "ORG_INVITATION"])(
    "%s stages a redacted body so the outbox never holds a live code or link",
    async (emailType) => {
      process.env.RESEND_API_KEY = "re_test";
      mockCreate.mockResolvedValue({ id: "fe-cred" });
      mockSend.mockResolvedValue({ data: { id: "re-cred" }, error: null });
      mockUpdate.mockResolvedValue({});

      await deliver(
        { ...message, html: "<p>123456</p>", text: "123456" },
        emailType,
      );

      const data = mockCreate.mock.calls[0][0].data;
      expect(data.htmlBody).not.toContain("123456");
      expect(data.textBody).toBeNull();
      // The inline send still carries the real message.
      expect(mockSend.mock.calls[0][0].html).toContain("123456");
    },
  );
});

describe("per-recipient daily cap", () => {
  it.each(["PASSWORD_RESET", "TWO_FACTOR_RECOVERY"])(
    "drops the sixth %s mail to one address before staging, and leaves other types alone",
    async (emailType) => {
      process.env.RESEND_API_KEY = "re_test";
      mockCreate.mockResolvedValue({ id: "fe-cap" });
      mockUpdate.mockResolvedValue({});
      mockSend.mockResolvedValue({ data: { id: "rs-cap" }, error: null });
      const reset = { ...message, to: "Capped@Example.com " };

      for (let i = 0; i < 5; i++) {
        expect((await deliver(reset, emailType)).success).toBe(true);
      }
      const capped = await deliver(
        { ...reset, to: "capped@example.com" },
        emailType,
      );

      expect(capped.success).toBe(false);
      expect(mockCreate).toHaveBeenCalledTimes(5);
      expect(mockSend).toHaveBeenCalledTimes(5);
      expect((await deliver(reset, "WELCOME")).success).toBe(true);
      expect((await deliver(reset, "STAFF_INVITE")).success).toBe(true);
    },
  );
});

describe("attempt-time recipient recheck and first-attempt anchor", () => {
  const guarded: RenderedEmail = {
    ...message,
    deliveryPolicy: { userId: "user-1", category: "APPOINTMENTS" },
  };
  const account = {
    email: "user@example.com",
    erasedAt: null,
    notificationPreferences: null,
  };

  beforeEach(() => {
    process.env.RESEND_API_KEY = "re_test";
    mockCreate.mockResolvedValue({ id: "fe-p" });
    mockUpdate.mockResolvedValue({});
    mockPolicyUser.mockResolvedValue(account);
    mockSend.mockResolvedValue({ data: { id: "re-p" }, error: null });
  });

  it("stores the account and category in typed columns and never sends them", async () => {
    const result = await deliver(guarded, "APPOINTMENT_BOOKED");

    expect(result.success).toBe(true);
    expect(mockCreate.mock.calls[0][0].data).toMatchObject({
      deliveryUserId: "user-1",
      deliveryCategory: "APPOINTMENTS",
    });
    expect(mockPolicyUser).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "user-1" } }),
    );
    expect(mockSend.mock.calls[0][0]).not.toHaveProperty("deliveryPolicy");
  });

  it("stores null columns for direct-address mail and reads no account", async () => {
    await deliver(message, "CONTACT_INQUIRY");

    expect(mockCreate.mock.calls[0][0].data).toMatchObject({
      deliveryUserId: null,
      deliveryCategory: null,
    });
    expect(mockPolicyUser).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("stamps firstAttemptAt once, only while unset, before the provider call", async () => {
    const order: string[] = [];
    mockUpdateMany.mockImplementation(async () => {
      order.push("stamp");
      return { count: 1 };
    });
    mockSend.mockImplementation(async () => {
      order.push("send");
      return { data: { id: "re-p" }, error: null };
    });

    await deliver(guarded, "APPOINTMENT_BOOKED");

    expect(order).toEqual(["stamp", "send"]);
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    // Only on the copy this send holds: unsettled, unattempted by the relay, its anchor unset, the message as staged.
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "fe-p",
        attempts: 0,
        firstAttemptAt: null,
        recipient: guarded.to,
        subject: guarded.subject,
        replyTo: expect.any(String),
        NOT: { status: { in: ["SENT", "DEAD_LETTER"] } },
      },
      data: { firstAttemptAt: expect.any(Date) },
    });
  });

  it.each([
    [{ ...account, email: "changed@example.com" }, "policy:recipient_changed"],
    [{ ...account, erasedAt: new Date() }, "policy:recipient_erased"],
    [
      {
        ...account,
        notificationPreferences: {
          allNotifications: true,
          emailEnabled: false,
        },
      },
      "policy:preference_changed",
    ],
  ])(
    "dead-letters a staged row whose account no longer accepts it (%#)",
    async (user, lastError) => {
      const staged = await stage(guarded, "APPOINTMENT_BOOKED");
      mockPolicyUser.mockResolvedValue(user);

      const result = await attempt(staged, guarded, "APPOINTMENT_BOOKED", {
        budgetMs: 1_000,
      });

      expect(result.success).toBe(false);
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockUpdateMany).not.toHaveBeenCalled();
      expect(mockUpdate).toHaveBeenCalledWith({
        where: inline("fe-p"),
        data: { status: "DEAD_LETTER", lastError },
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["demoted to STAFF", { ...account, role: "STAFF", banned: false }],
    ["banned", { ...account, role: "ADMIN", banned: true }],
  ])(
    "dead-letters an admin digest whose recipient was %s after staging, without sending",
    async (_label, user) => {
      const staged = await stage(guarded, "LARGE_ACTION_DIGEST");
      mockPolicyUser.mockResolvedValue(user);

      await attempt(staged, guarded, "LARGE_ACTION_DIGEST", {
        budgetMs: 1_000,
      });

      expect(mockSend).not.toHaveBeenCalled();
      expect(mockUpdate).toHaveBeenCalledWith({
        where: inline("fe-p"),
        data: {
          status: "DEAD_LETTER",
          lastError: "policy:recipient_not_admin",
        },
      });
    },
  );

  it("dead-letters a row suppressed after staging, right before the send", async () => {
    const staged = await stage(guarded, "APPOINTMENT_BOOKED");
    mockFindSuppression.mockResolvedValue({
      email: "user@example.com",
      reason: "COMPLAINT",
    });

    await attempt(staged, guarded, "APPOINTMENT_BOOKED", { budgetMs: 1_000 });

    expect(mockSend).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith({
      where: inline("fe-p"),
      data: { status: "DEAD_LETTER", lastError: "suppressed:COMPLAINT" },
    });
  });

  it("leaves the row pending and sends nothing when the account cannot be read", async () => {
    const staged = await stage(guarded, "APPOINTMENT_BOOKED");
    mockPolicyUser.mockRejectedValueOnce(new Error("pool unavailable"));

    const result = await attempt(staged, guarded, "APPOINTMENT_BOOKED", {
      budgetMs: 1_000,
    });

    expect(result).toMatchObject({ success: false, staged: true });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    const data = mockUpdate.mock.calls[0][0].data;
    expect(data.status).toBeUndefined();
    expect(data.lastError).toContain("pool unavailable");
  });

  it("persists an unstaged message with its policy when the recheck cannot read", async () => {
    mockPolicyUser.mockRejectedValueOnce(new Error("pool unavailable"));

    await attempt(null, guarded, "APPOINTMENT_BOOKED", { budgetMs: 1_000 });

    expect(mockSend).not.toHaveBeenCalled();
    expect(mockCreate.mock.calls[0][0].data).toMatchObject({
      status: "PENDING",
      deliveryUserId: "user-1",
      deliveryCategory: "APPOINTMENTS",
    });
  });
});

describe("credential send retry", () => {
  const ok = { data: { id: "re-ok" }, error: null, headers: null };
  const resendError = (
    name: string,
    statusCode: number | null,
    headers: Record<string, string> | null = null,
  ) => ({ data: null, error: { name, statusCode, message: name }, headers });

  beforeEach(() => {
    vi.useFakeTimers();
    mockSend.mockReset();
    process.env.RESEND_API_KEY = "re_test";
    mockCreate.mockResolvedValue({ id: "fe-c" });
    mockUpdate.mockResolvedValue({});
  });
  afterEach(() => vi.useRealTimers());

  async function settle<T>(pending: Promise<T>): Promise<T> {
    await vi.advanceTimersByTimeAsync(10_000);
    return pending;
  }

  // Another sender's refusal ends the trial: the store's upsert clears the claim and moves the deadline on.
  const refusedElsewhere = () =>
    recordSendingStop(
      mockStop.store ?? fakeStopStore(),
      dailyStop(new Date(Date.now() + 3_600_000)),
    );

  it("makes no retry once another sender's refusal ended the trial it held", async () => {
    mockStop.store = fakeStopStore(dailyStop(new Date(Date.now() - 1_000)));
    mockSend.mockImplementationOnce(async () => {
      await refusedElsewhere();
      return resendError("internal_server_error", 500);
    });
    const staged = await stage(message, "PASSWORD_RESET");

    const result = await settle(
      attempt(staged, message, "PASSWORD_RESET", { budgetMs: 8_000 }),
    );

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
  });

  // A refusal that commits just before the last check: the store records it on the admission read.
  const refusedBeforeCheck = () => {
    const store = mockStop.store ?? fakeStopStore();
    const read = store.$queryRaw.getMockImplementation();
    store.$queryRaw.mockImplementationOnce(async (sql, ...values) => {
      await refusedElsewhere();
      return read ? read(sql, ...values) : [];
    });
  };

  it.each([
    ["a trial", () => dailyStop(new Date(Date.now() - 1_000))],
    ["an ordinary send, with no stop at its gate", () => null],
  ])(
    "makes no call when a refusal commits before %s's last check, and writes no anchor",
    async (_, initial) => {
      mockStop.store = fakeStopStore(initial());
      refusedBeforeCheck();
      const staged = await stage(message, "APPOINTMENT_BOOKED");

      const result = await settle(
        attempt(staged, message, "APPOINTMENT_BOOKED", { budgetMs: 8_000 }),
      );

      expect(mockSend).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(mockUpdateMany).not.toHaveBeenCalled();
    },
  );

  it("waits out a rate-limit 429's retry-after, resends under the same row key, and marks the row SENT", async () => {
    mockSend
      .mockResolvedValueOnce(
        resendError("rate_limit_exceeded", 429, { "retry-after": "1" }),
      )
      .mockResolvedValueOnce(ok);
    const staged = await stage(message, "EMAIL_VERIFICATION");
    expect(staged?.idempotencyKey).toBe("EMAIL_VERIFICATION/failed-email/fe-c");

    const pending = attempt(staged, message, "EMAIL_VERIFICATION", {
      budgetMs: 8_000,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const result = await settle(pending);

    expect(result.success).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls.map(([, opts]) => opts.idempotencyKey)).toEqual([
      staged?.idempotencyKey,
      staged?.idempotencyKey,
    ]);
    // The refused first try leaves no mark; the retry sets its own.
    expect(mockUpdate.mock.calls.map(([args]) => args.data)).toEqual([
      { firstAttemptAt: null },
      expect.objectContaining({ status: "SENT", resendId: "re-ok" }),
    ]);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("records a reset link's rate limit before anything else, and does not retry a pause longer than its wait", async () => {
    mockSend.mockResolvedValue(
      resendError("rate_limit_exceeded", 429, { "retry-after": "30" }),
    );
    const staged = await stage(message, "PASSWORD_RESET");

    const result = await settle(
      attempt(staged, message, "PASSWORD_RESET", { budgetMs: 8_000 }),
    );

    expect(result.success).toBe(false);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockStop.store?.current()).toMatchObject({ reason: "RATE_LIMIT" });
    expect(mockTxUpdate.mock.calls[0][0].data).toMatchObject({
      status: "DEAD_LETTER",
      lastError: expect.stringMatching(/^stopped:rate_limit: /),
    });
  });

  it("keeps the account stop when a reset link's timeout is followed by a quota refusal, and records the link unconfirmed", async () => {
    mockSend
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
      .mockResolvedValueOnce(resendError("daily_quota_exceeded", 429));
    const staged = await stage(message, "PASSWORD_RESET");

    await settle(
      attempt(staged, message, "PASSWORD_RESET", { budgetMs: 8_000 }),
    );

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockStop.store?.current()).toMatchObject({ reason: "DAILY_QUOTA" });
    expect(mockTxUpdate.mock.calls[0][0].data).toMatchObject({
      status: "DEAD_LETTER",
      lastError: expect.stringMatching(/^review:delivery_unconfirmed: /),
    });
  });

  // The request answers by `credentialMailBlocked`; the send after it by the gate in `attempt()`.
  const SECOND = 1_000;
  const states: Array<[string, (now: number) => FakeStop | null, boolean]> = [
    ["no stop", () => null, true],
    ["a rate-limit pause with 1 s left", (now) => pause(now, SECOND), true],
    ["3 s left", (now) => pause(now, 3 * SECOND), true],
    ["4 s left", (now) => pause(now, 4 * SECOND), false],
    ["60 s left", (now) => pause(now, 60 * SECOND), false],
    [
      "a daily quota stop",
      (now) => dailyStop(new Date(now + 3_600_000)),
      false,
    ],
    [
      "a monthly quota stop",
      (now) => ({
        ...dailyStop(new Date(now + 3_600_000)),
        reason: "MONTHLY_QUOTA",
      }),
      false,
    ],
    [
      "an elapsed stop, trial free",
      (now) => dailyStop(new Date(now - 1)),
      true,
    ],
    [
      "an elapsed stop, trial held by another sender",
      (now) => ({
        ...dailyStop(new Date(now - 1)),
        trialUntil: new Date(now + 60 * SECOND),
      }),
      false,
    ],
  ];
  function pause(now: number, ms: number): FakeStop {
    return {
      reason: "RATE_LIMIT",
      refusal: "rate_limit_exceeded: slow down",
      refusedAt: new Date(now - SECOND),
      until: new Date(now + ms),
    };
  }

  it.each(states)(
    "with %s, refuses the request exactly when the code would not be sent",
    async (_, stateAt, sent) => {
      mockSend.mockResolvedValue(ok);
      mockStop.store = fakeStopStore(stateAt(Date.now()));

      const refused = credentialMailBlocked(
        await readSendingStop(prisma),
        new Date(),
      );
      await settle(
        attempt(
          { id: "fe-c", idempotencyKey: "k" },
          message,
          "EMAIL_VERIFICATION",
          { budgetMs: 8_000 },
        ),
      );

      expect(refused).toBe(!sent);
      expect(mockSend.mock.calls.length > 0).toBe(sent);
    },
  );

  it.each([
    [
      "a timeout",
      () =>
        mockSend.mockRejectedValueOnce(
          new DOMException("aborted", "AbortError"),
        ),
    ],
    [
      "a 5xx",
      () =>
        mockSend.mockResolvedValueOnce(
          resendError("internal_server_error", 500),
        ),
    ],
    [
      "a connection error",
      () =>
        mockSend.mockResolvedValueOnce(resendError("application_error", null)),
    ],
  ])(
    "resends a reset link once after %s under the same key",
    async (_, failFirst) => {
      failFirst();
      mockSend.mockResolvedValueOnce(ok);
      const staged = await stage(message, "PASSWORD_RESET");

      const result = await settle(
        attempt(staged, message, "PASSWORD_RESET", { budgetMs: 8_000 }),
      );

      expect(result.success).toBe(true);
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[1][1].idempotencyKey).toBe(
        "PASSWORD_RESET/failed-email/fe-c",
      );
      expect(mockSend.mock.calls[1][1].idempotencyKey).toBe(
        mockSend.mock.calls[0][1].idempotencyKey,
      );
      expect(mockUpdate.mock.calls[0][0].data.status).toBe("SENT");
      expect(mockCaptureException).not.toHaveBeenCalled();
    },
  );

  it("records a send that failed twice on the row once and leaves the report to its caller", async () => {
    mockSend.mockResolvedValue(resendError("internal_server_error", 503));
    const staged = await stage(message, "STAFF_INVITE");

    const result = await settle(
      attempt(staged, message, "STAFF_INVITE", { budgetMs: 8_000 }),
    );

    expect(result.success).toBe(false);
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].data).toEqual({
      lastError: "internal_server_error: internal_server_error",
    });
    expect(result).toMatchObject({ failure: { kind: "transient" } });
    expect(mockCaptureException).not.toHaveBeenCalled();
    // The row stays redacted: the retry stores nothing new.
    expect(mockCreate.mock.calls[0][0].data.htmlBody).toBe(
      "[redacted: this email carried a single-use credential]",
    );
  });

  it("retries a staff invite through its real sender under the row's key", async () => {
    const { sendPasswordResetEmail } = await import("@/lib/email");
    mockSend
      .mockResolvedValueOnce(resendError("internal_server_error", 502))
      .mockResolvedValueOnce(ok);

    const result = await settle(
      sendPasswordResetEmail({
        email: "new-operator@example.com",
        name: "Ops",
        token: "live-token",
        userId: "op-1",
        invite: true,
      }),
    );

    expect(result.success).toBe(true);
    expect(mockCreate.mock.calls[0][0].data).toMatchObject({
      emailType: "STAFF_INVITE",
      htmlBody: "[redacted: this email carried a single-use credential]",
    });
    expect(mockSend.mock.calls.map(([, opts]) => opts.idempotencyKey)).toEqual([
      "STAFF_INVITE/failed-email/fe-c",
      "STAFF_INVITE/failed-email/fe-c",
    ]);
    expect(mockSend.mock.calls[1][0].subject).toBe(
      "Set your Familiarise staff password",
    );
  });

  it("retries an organisation invitation once after a 503 under its row key, and not after a quota refusal", async () => {
    mockSend
      .mockResolvedValueOnce(resendError("service_unavailable", 503))
      .mockResolvedValueOnce(ok);
    const staged = await stage(message, "ORG_INVITATION");

    const sent = await settle(
      attempt(staged, message, "ORG_INVITATION", { budgetMs: 5_000 }),
    );

    expect(sent.success).toBe(true);
    expect(mockSend.mock.calls.map(([, opts]) => opts.idempotencyKey)).toEqual([
      "ORG_INVITATION/failed-email/fe-c",
      "ORG_INVITATION/failed-email/fe-c",
    ]);
    mockSend.mockReset();
    mockSend.mockResolvedValue(resendError("daily_quota_exceeded", 429));
    await settle(
      attempt(
        await stage(message, "ORG_INVITATION"),
        message,
        "ORG_INVITATION",
        { budgetMs: 5_000 },
      ),
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "a quota 429",
      resendError("daily_quota_exceeded", 429, { "retry-after": "1" }),
    ],
    ["a validation 4xx", resendError("validation_error", 422)],
  ])("does not retry %s", async (_, failure) => {
    mockSend.mockResolvedValue(failure);
    const staged = await stage(message, "EMAIL_VERIFICATION");

    await settle(
      attempt(staged, message, "EMAIL_VERIFICATION", { budgetMs: 8_000 }),
    );

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  const timeout = () => new DOMException("aborted", "AbortError");

  it("rechecks suppression after the wait and sends nothing to an address suppressed meanwhile", async () => {
    mockSend.mockResolvedValueOnce(resendError("internal_server_error", 503));
    mockFindSuppression
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ email: message.to, reason: "COMPLAINT" });
    const staged = await stage(message, "PASSWORD_RESET");

    const result = await settle(
      attempt(staged, message, "PASSWORD_RESET", { budgetMs: 8_000 }),
    );

    expect(result.success).toBe(false);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "suppressed:COMPLAINT",
    });
  });

  it("dead-letters a reset link as unconfirmed after a timeout then a concurrent-request 409, keeping its key", async () => {
    mockSend
      .mockRejectedValueOnce(timeout())
      .mockResolvedValueOnce(
        resendError("concurrent_idempotent_requests", 409),
      );
    const staged = await stage(message, "PASSWORD_RESET");

    const result = await settle(
      attempt(staged, message, "PASSWORD_RESET", { budgetMs: 8_000 }),
    );

    expect(result.success).toBe(false);
    expect(mockSend.mock.calls[1][1].idempotencyKey).toBe(
      staged?.idempotencyKey,
    );
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: expect.stringMatching(/^review:delivery_unconfirmed: /),
    });
  });

  it("does not resend a sign-up code whose first attempt timed out, since a newer code may have replaced it", async () => {
    mockSend.mockRejectedValueOnce(timeout()).mockResolvedValueOnce(ok);
    const staged = await stage(message, "EMAIL_VERIFICATION");

    await settle(
      attempt(staged, message, "EMAIL_VERIFICATION", { budgetMs: 8_000 }),
    );

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: expect.stringMatching(/^review:delivery_unconfirmed: /),
    });
  });

  it("leaves a non-credential email at one attempt", async () => {
    mockSend.mockResolvedValue(resendError("internal_server_error", 500));
    const staged = await stage(message, "WELCOME");

    await settle(attempt(staged, message, "WELCOME", { budgetMs: 8_000 }));

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].data.lastError).toContain(
      "internal_server_error",
    );
  });
});

/** The welcome as a confirmation sends it: rendered, staged, then attempted. */
async function sendWelcome(email: string) {
  const message = await prepareNewsletterWelcomeEmail({ email, name: null });
  if (!message) throw new Error("The welcome did not render");
  await attemptStagedEmail(
    await stageNewsletterWelcomeEmail(undefined, email, message),
    8_000,
  );
}

describe("the relay sends the request the inline attempt sent", () => {
  const account = {
    email: "user@example.com",
    erasedAt: null,
    notificationPreferences: null,
  };
  const unavailable = {
    data: null,
    error: {
      name: "service_unavailable",
      statusCode: 503,
      message: "try later",
    },
    headers: null,
  };
  const OLD_SECRET = process.env.BETTER_AUTH_SECRET;

  beforeEach(() => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.BETTER_AUTH_SECRET = "test-auth-secret-at-least-32-chars-long";
    mockCreate.mockResolvedValue({ id: "fe-eq" });
    mockUpdate.mockResolvedValue({ count: 1 });
    mockPolicyUser.mockResolvedValue(account);
    // The inline send meets a 503, so the row is left for the relay.
    mockSend.mockResolvedValue(unavailable);
  });
  afterEach(() => {
    if (OLD_SECRET === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = OLD_SECRET;
  });

  /** The row `stage()` wrote, read back by the relay once it is due. */
  async function relayStored(): Promise<[Record<string, unknown>, unknown]> {
    const data = mockCreate.mock.calls[0][0].data;
    const row = makeFailedEmail({
      ...data,
      id: "fe-eq",
      headers: data.headers ?? null,
      tags: data.tags ?? null,
      nextRetryAt: new Date(OUTBOX_T0),
    });
    const { store } = createStatefulOutboxStore({ emails: [row] });
    store.user.findUnique = mockPolicyUser;
    const sender = makeRelaySender();
    const result = await runEmailRetryTick({
      prisma: store,
      resend: sender,
      now: () => OUTBOX_T0,
    });
    expect(result.sent).toBe(1);
    return sender.send.mock.calls[0] as [Record<string, unknown>, unknown];
  }

  const lifecycleUrl = () => buildEmailUnsubscribeUrl("user-1", "APPOINTMENTS");
  const cases: Array<[string, () => Promise<unknown>]> = [
    [
      "a required notice, no headers",
      () => deliver(message, "PAYMENT_SUCCESS"),
    ],
    [
      "an optional lifecycle email whose only link is HTML-escaped",
      () =>
        deliver(
          {
            ...message,
            html: `<a href="${lifecycleUrl().replace(/&/g, "&amp;")}">Unsubscribe</a>`,
            text: undefined,
            headers: listUnsubscribeHeaders(lifecycleUrl()),
            deliveryPolicy: { userId: "user-1", category: "APPOINTMENTS" },
          },
          "APPOINTMENT_REMINDER",
        ),
    ],
    ["the newsletter welcome", () => sendWelcome("ravi@example.in")],
    [
      "the contact form, replying to the visitor",
      () =>
        sendContactInquiryEmail({
          firstName: "Asha",
          lastName: "Rao",
          email: "asha@example.in",
          referenceNumber: "MSG-0A1B2C3D",
          subject: "Pricing",
          message: "Hello",
        }),
    ],
    [
      "a newsletter campaign message",
      () =>
        deliver(
          campaignMessage("reader@example.in", {
            subject: "December",
            htmlBody: "<p>News</p>",
            textBody: "News",
          }),
          "NEWSLETTER_BROADCAST",
        ),
    ],
    [
      "an organisation's overdue-invoice notice to its billing member",
      async () => {
        const prepared = await prepareRecipientEmails({
          recipients: [
            {
              userId: "user-1",
              category: "ORG_BILLING",
              email: "user@example.com",
              name: "Priya",
              zone: "Asia/Kolkata",
              allowed: true,
              unsubscribeUrl: buildEmailUnsubscribeUrl("user-1", "ORG_BILLING"),
            },
          ],
          emailType: "ORG_INVOICE_OVERDUE",
          from: "Familiarise Finance <finance@mail.familiarisenow.com>",
          subject: () => "Invoice INV-7 is 3 days overdue",
          render: () => createElement("p", null, "Overdue"),
          entityRef: "orgInvoice:inv-7",
        });
        return deliver(prepared.messages[0], "ORG_INVOICE_OVERDUE");
      },
    ],
  ];

  it.each(cases)(
    "%s: the same fields, bytes and key",
    async (_name, sendInline) => {
      await sendInline();
      expect(mockSend).toHaveBeenCalledTimes(1);
      const [inlineRequest, inlineOptions] = mockSend.mock.calls[0];

      const [request, options] = await relayStored();

      expect(request).toEqual(inlineRequest);
      expect(JSON.stringify(request)).toBe(JSON.stringify(inlineRequest));
      expect(options).toMatchObject({
        idempotencyKey: inlineOptions.idempotencyKey,
      });
    },
  );

  it("sends the newsletter welcome with its one-click headers inline", async () => {
    await sendWelcome("ravi@example.in");

    const headers = listUnsubscribeHeaders(
      buildUnsubscribeUrl("ravi@example.in"),
    );
    expect(mockSend.mock.calls[0][0].headers).toEqual(headers);
    expect(mockCreate.mock.calls[0][0].data.headers).toEqual(headers);
  });

  it("stores the message's tags and sends them, with the environment that made it", async () => {
    const tags = [{ name: "audience", value: "learner" }];
    await deliver({ ...message, tags }, "WELCOME");

    const sent = [...tags, { name: "environment", value: "unknown" }];
    expect(mockSend.mock.calls[0][0].tags).toEqual(sent);
    expect(mockCreate.mock.calls[0][0].data.tags).toEqual(sent);
  });

  describe("on a named deployment", () => {
    const OLD_ENVIRONMENT = process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
    afterEach(() => {
      if (OLD_ENVIRONMENT === undefined) {
        delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
      } else process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = OLD_ENVIRONMENT;
    });

    it("keeps the maker's environment when another deployment's relay sends the row", async () => {
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "preview";
      await deliver(message, "PAYMENT_SUCCESS");
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";

      const [request] = await relayStored();

      expect(request).toMatchObject({
        tags: [{ name: "environment", value: "preview" }],
      });
    });

    it("writes a name Resend accepts as a tag value", async () => {
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "branch: dev.2";
      await deliver(message, "WELCOME");

      expect(mockSend.mock.calls[0][0].tags).toEqual([
        { name: "environment", value: "branch--dev-2" },
      ]);
    });
  });

  it("dead-letters an idempotency mismatch for review and reports it once under its own fingerprint", async () => {
    mockCreate.mockResolvedValue({ id: "fe-m" });
    mockSend.mockResolvedValue({
      data: null,
      error: {
        name: "invalid_idempotent_request",
        statusCode: 409,
        message: "Same idempotency key used with a different request payload",
      },
      headers: null,
    });

    const result = await deliver(message, "WELCOME");

    expect(result).toMatchObject({
      success: false,
      failure: { kind: "idempotency_mismatch" },
    });
    expect(mockUpdate).toHaveBeenCalledWith({
      where: inline("fe-m"),
      data: {
        status: "DEAD_LETTER",
        lastError:
          "review:idempotency_mismatch: invalid_idempotent_request: Same idempotency key used with a different request payload",
      },
    });
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-idempotency-mismatch", "invalid_idempotent_request"],
    });
  });
});

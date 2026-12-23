/**
 * @vitest-environment node
 */

/**
 * #474 — `runEmailRetryTick` replays dead-lettered transactional emails, so
 * its backoff / status semantics are the contract for "did the email
 * eventually go out". The tests pin:
 *
 *   - success → status=SENT with sentAt, no nextRetryAt churn.
 *   - re-send failure → status=RETRY with the NEXT backoff slot.
 *   - the full 1m/5m/30m/2h backoff walk (BACKOFF_MS), then DEAD_LETTER once
 *     attempt 5 is exhausted (operator-replayable; verbatim message preserved).
 *   - the stored request is replayed verbatim (no re-render, no dispatcher,
 *     no derived header or sender); one that does not parse is never sent.
 *   - #1298: the replay carries the content-derived idempotency key, a
 *     terminal error dead-letters on attempt 1, and an expired verification
 *     row is dead-lettered without a send.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
const mockCaptureMessage = vi.hoisted(() => vi.fn());
const mockPostOpsChat = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/ops-chat", () => ({
  postOpsChat: (...args: unknown[]) => mockPostOpsChat(...args),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/core")>("@sentry/core")),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

import {
  runEmailRetryTick,
  BACKOFF_MS,
  USAGE_READ_MS,
  type FailedEmailStore,
  type RelaySender,
} from "@/jobs/email/retry-failed-emails";
import { SEND_GAP_MS } from "@/lib/email/config";
import { HELD_TIER_WHERE } from "@/lib/email/mail-tier";
import { recordSendingStop } from "@/lib/email/sending-stop";
import { idempotencyKeyFor } from "@/lib/email/idempotency";
import type {
  EmailSuppression,
  EmailOutbox,
  EmailBatchOutbox,
  Prisma,
} from "@prisma/client";
import type { CreateEmailResponse } from "resend";
import {
  dailyStop,
  fakeStopStore,
  noSendingStop,
  type FakeStop,
  type FakeUsage,
} from "../fixtures/sending-stop-store.vt";

function makeRow(overrides: Partial<EmailOutbox> = {}): EmailOutbox {
  return {
    id: "fe-1",
    recipient: "user@example.com",
    fromAddress: "Familiarise Payments <payments@mail.familiarisenow.com>",
    replyTo: null,
    subject: "Payment Confirmed",
    htmlBody: "<p>Thanks</p>",
    textBody: null,
    emailType: "PAYMENT_SUCCESS",
    status: "PENDING",
    attempts: 0,
    nextRetryAt: new Date("2026-06-16T11:59:00Z"),
    lastError: "rate limited",
    sentAt: null,
    // #1654 — the outbox columns; a replayed dead-letter row has neither yet.
    resendId: null,
    entityRef: null,
    deliveryUserId: null,
    deliveryCategory: null,
    firstAttemptAt: null,
    headers: null,
    tags: null,
    createdAt: new Date("2026-06-16T11:58:00Z"),
    updatedAt: new Date("2026-06-16T11:58:00Z"),
    ...overrides,
  };
}

function makeBatchRow(
  overrides: Partial<EmailBatchOutbox> = {},
): EmailBatchOutbox {
  return {
    id: "feb-1",
    idempotencyKey: "NEWSLETTER_BROADCAST/abc",
    emailType: "NEWSLETTER_BROADCAST",
    payload: [{ from: "a@x", to: "b@y", subject: "s", html: "<p/>" }],
    status: "PENDING",
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    sentAt: null,
    firstAttemptAt: null,
    createdAt: new Date("2026-06-16T11:58:00Z"),
    updatedAt: new Date("2026-06-16T11:58:00Z"),
    ...overrides,
  };
}

// #1647 — the store grew a suppression read and the batch outbox; both are
// empty unless a test hands them rows.
function makePrismaStub(
  initialRow: EmailOutbox,
  extra: {
    suppressions?: Pick<EmailSuppression, "email" | "reason">[];
    batches?: EmailBatchOutbox[];
    rows?: EmailOutbox[];
    stop?: FakeStop;
    usage?: FakeUsage;
  } = {},
) {
  // A write filtered on status is a settle; an unfiltered one is an anchor stamp.
  const updates: Prisma.EmailOutboxUpdateManyArgs[] = [];
  const batchUpdates: Prisma.EmailBatchOutboxUpdateManyArgs[] = [];
  const stamps: Prisma.EmailOutboxUpdateManyArgs[] = [];
  const batchStamps: Prisma.EmailBatchOutboxUpdateManyArgs[] = [];
  const suppressions = extra.suppressions ?? [];
  const stop = fakeStopStore(
    extra.stop ?? null,
    extra.usage,
    () => FROZEN_NOW_MS,
  );
  // A row settled once stays settled: a second conditional settle matches nothing.
  const settled = new Set<unknown>();
  const settleOnce = (args: {
    where?: { id?: unknown };
    data: { status?: unknown };
  }) => {
    if (settled.has(args.where?.id)) return { count: 0 };
    if (args.data.status === "SENT" || args.data.status === "DEAD_LETTER") {
      settled.add(args.where?.id);
    }
    return { count: 1 };
  };
  const prisma: FailedEmailStore = {
    emailSendingStop: stop.emailSendingStop,
    $queryRaw: stop.$queryRaw,
    // One connection: a transaction's writes land in the same lists.
    $transaction: (fn) => fn(prisma),
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    emailOutbox: {
      findMany: vi.fn().mockResolvedValue(extra.rows ?? [initialRow]),
      updateMany: vi
        .fn()
        .mockImplementation((args: Prisma.EmailOutboxUpdateManyArgs) => {
          if (!args.where?.status) {
            stamps.push(args);
            return Promise.resolve({ count: 1 });
          }
          const outcome = settleOnce(args);
          if (outcome.count > 0) updates.push(args);
          return Promise.resolve(outcome);
        }),
    },
    emailSuppression: {
      findMany: vi.fn().mockResolvedValue(suppressions),
      findUnique: vi.fn(async (args: { where: { email: string } }) => {
        const hit = suppressions.find((row) => row.email === args.where.email);
        return hit ? { reason: hit.reason } : null;
      }),
    },
    emailBatchOutbox: {
      findMany: vi.fn().mockResolvedValue(extra.batches ?? []),
      updateMany: vi
        .fn()
        .mockImplementation((args: Prisma.EmailBatchOutboxUpdateManyArgs) => {
          if (!args.where?.status) {
            batchStamps.push(args);
            return Promise.resolve({ count: 1 });
          }
          const outcome = settleOnce(args);
          if (outcome.count > 0) batchUpdates.push(args);
          return Promise.resolve(outcome);
        }),
    },
  };
  return { prisma, updates, batchUpdates, stamps, batchStamps, stop };
}

function mockResend(
  impl: () => Promise<CreateEmailResponse>,
  batchImpl: Mock = vi.fn(),
): RelaySender & { send: Mock } {
  const send = vi.fn(impl);
  return {
    send,
    emails: { send },
    batch: { send: batchImpl } as unknown as RelaySender["batch"],
  };
}

const FROZEN_NOW_MS = new Date("2026-06-16T12:00:00Z").getTime();

describe("runEmailRetryTick — backoff schedule", () => {
  it("matches the outbound-webhook worker's 1m/5m/30m/2h/8h schedule", () => {
    expect(BACKOFF_MS).toEqual({
      1: 60_000,
      2: 5 * 60_000,
      3: 30 * 60_000,
      4: 2 * 60 * 60_000,
      5: 8 * 60 * 60_000,
    });
  });

  // attempts-before → expected nextRetryAt offset. The worker looks up the
  // slot for the NEXT attempt (attempts+2), matching the webhook worker: a row
  // at attempts=0 we just re-sent (attempt 1) → schedule attempt 2 at +5min.
  const cases: Array<[number, number]> = [
    [0, BACKOFF_MS[2]], // attempt 1 failed → attempt 2 slot (5m)
    [1, BACKOFF_MS[3]], // attempt 2 failed → attempt 3 slot (30m)
    [2, BACKOFF_MS[4]], // attempt 3 failed → attempt 4 slot (2h)
    [3, BACKOFF_MS[5]], // attempt 4 failed → attempt 5 slot (8h, last)
  ];
  it.each(cases)(
    "row at attempts=%i reschedules at +%ims on a re-send failure",
    async (attempts, expectedOffset) => {
      const stub = makePrismaStub(makeRow({ attempts }));
      const resend = mockResend(async () => {
        throw new Error("Resend 503");
      });

      const result = await runEmailRetryTick({
        prisma: stub.prisma,
        resend,
        now: () => FROZEN_NOW_MS,
      });

      expect(result.retried).toBe(1);
      const data = stub.updates[0].data as {
        status: string;
        attempts: number;
        nextRetryAt: Date;
      };
      expect(data.status).toBe("RETRY");
      expect(data.attempts).toBe(attempts + 1);
      expect(data.nextRetryAt.toISOString()).toBe(
        new Date(FROZEN_NOW_MS + expectedOffset).toISOString(),
      );
    },
  );

  it("flips to DEAD_LETTER instead of scheduling a 6th attempt and alerts Sentry (#1926, #531)", async () => {
    mockCaptureMessage.mockClear();
    const stub = makePrismaStub(makeRow({ attempts: 4, status: "RETRY" }));
    const resend = mockResend(async () => {
      throw new Error("Resend still down");
    });

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.deadLettered).toBe(1);
    expect(stub.updates[0].data).toMatchObject({
      status: "DEAD_LETTER",
      attempts: 5,
      lastError: "Resend still down",
    });
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining("email retry exhausted 5 attempts"),
      expect.objectContaining({
        level: "error",
        tags: expect.objectContaining({
          subsystem: "email",
          outbox_dead_letter: "true",
        }),
      }),
    );
    // No nextRetryAt churn on the terminal state.
    expect(
      (stub.updates[0].data as { nextRetryAt?: Date }).nextRetryAt,
    ).toBeUndefined();
  });
});

describe("runEmailRetryTick — success path", () => {
  it("marks SENT with sentAt and replays the stored fields verbatim", async () => {
    const stub = makePrismaStub(
      makeRow({
        textBody: "Thanks (text)",
        replyTo: "support@familiarisenow.com",
      }),
    );
    const resend = mockResend(async () => ({
      data: { id: "re-1" },
      error: null,
      headers: null,
    }));

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.sent).toBe(1);
    // Verbatim replay — exactly the persisted rendered fields — under the
    // same content-derived key the sender used, so Resend dedupes a replay.
    expect(resend.send).toHaveBeenCalledWith(
      {
        from: "Familiarise Payments <payments@mail.familiarisenow.com>",
        to: "user@example.com",
        subject: "Payment Confirmed",
        html: "<p>Thanks</p>",
        text: "Thanks (text)",
        replyTo: "support@familiarisenow.com",
      },
      expect.objectContaining({
        idempotencyKey: idempotencyKeyFor(
          {
            to: "user@example.com",
            subject: "Payment Confirmed",
            html: "<p>Thanks</p>",
          },
          "PAYMENT_SUCCESS",
          "fe-1",
        ),
      }),
    );
    // #1654 — the provider id lands on the row so support can trace it.
    expect(stub.updates[0].data).toMatchObject({
      status: "SENT",
      attempts: 1,
      lastError: null,
      resendId: "re-1",
    });
    expect(
      (stub.updates[0].data as { sentAt: Date }).sentAt.toISOString(),
    ).toBe(new Date(FROZEN_NOW_MS).toISOString());
  });

  it("sends the stored headers and tags as they are", async () => {
    const headers = {
      "List-Unsubscribe": "<https://familiarisenow.com/u>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };
    const tags = [{ name: "env", value: "production" }];
    const stub = makePrismaStub(makeRow({ headers, tags }));
    const resend = mockResend(async () => ({
      data: { id: "re-2" },
      error: null,
      headers: null,
    }));

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send.mock.calls[0][0]).toEqual({
      from: "Familiarise Payments <payments@mail.familiarisenow.com>",
      to: "user@example.com",
      subject: "Payment Confirmed",
      html: "<p>Thanks</p>",
      headers,
      tags,
    });
  });

  it("dead-letters a row whose stored request does not parse or names no sender, without a send, in one report", async () => {
    const rows = [
      makeRow({ id: "fe-nofrom", fromAddress: null }),
      makeRow({ id: "fe-headers", headers: { "List-Unsubscribe": 7 } }),
      makeRow({ id: "fe-tags", tags: [{ name: "env tag", value: "x" }] }),
    ];
    const stub = makePrismaStub(rows[0], { rows });
    const resend = mockResend(async () => ({
      data: { id: "re-never" },
      error: null,
      headers: null,
    }));
    mockCaptureMessage.mockClear();

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).not.toHaveBeenCalled();
    expect(stub.stamps).toEqual([]);
    expect(stub.updates.map((u) => [u.where?.id, u.data])).toEqual(
      rows.map((row) => [
        row.id,
        {
          status: "DEAD_LETTER",
          lastError: expect.stringMatching(/^review:stored_request_invalid/),
        },
      ]),
    );
    expect(result.deadLettered).toBe(3);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-stored-request-invalid", "PAYMENT_SUCCESS"],
    });
  });

  it("treats a Resend error returned without throwing as a failure", async () => {
    const stub = makePrismaStub(makeRow());
    // Resend resolves with { error } on API-level failures (rate limit, invalid
    // key, validation) instead of throwing — this must NOT be read as a success.
    const resend = mockResend(async () => ({
      data: null,
      error: {
        message: "try again",
        name: "application_error",
        statusCode: 500,
      },
      headers: null,
    }));

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.sent).toBe(0);
    expect(result.retried).toBe(1);
    expect(stub.updates[0].data).toMatchObject({
      status: "RETRY",
      lastError: "application_error: try again",
    });
  });
});

describe("runEmailRetryTick — pacing (#1654)", () => {
  afterEach(() => vi.useRealTimers());

  it("waits the send gap between two rows so the drain stays under Resend's rate limit", async () => {
    vi.useFakeTimers();
    const rows = [makeRow({ id: "fe-a" }), makeRow({ id: "fe-b" })];
    const prisma: FailedEmailStore = {
      ...noSendingStop(() => prisma),
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      emailOutbox: {
        findMany: vi.fn().mockResolvedValue(rows),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      emailSuppression: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      emailBatchOutbox: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(),
      },
    };
    const resend = mockResend(async () => ({
      data: { id: "re-x" },
      error: null,
      headers: null,
    }));

    const tick = runEmailRetryTick({
      prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(resend.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SEND_GAP_MS - 1);
    expect(resend.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await tick;
    expect(resend.send).toHaveBeenCalledTimes(2);
    expect(result.sent).toBe(2);
  });
});

describe("runEmailRetryTick — terminal and expired rows (#1298)", () => {
  it("dead-letters a terminal error on attempt 1 instead of walking the backoff", async () => {
    const stub = makePrismaStub(makeRow());
    const resend = mockResend(async () => ({
      data: null,
      error: {
        message: "API key is invalid",
        name: "validation_error",
        statusCode: 401,
      },
      headers: null,
    }));

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.retried).toBe(0);
    expect(result.deadLettered).toBe(1);
    expect(stub.updates[0].data).toMatchObject({
      status: "DEAD_LETTER",
      attempts: 1,
      lastError: "validation_error: API key is invalid",
    });
  });

  it("treats a 422 validation_error (e.g. an example.com recipient) as terminal on attempt 1", async () => {
    // #1298 — the retry worker replayed such a row four times on 2026-09-14;
    // a body Resend rejects is never accepted by re-sending it unchanged.
    const stub = makePrismaStub(makeRow());
    const resend = mockResend(async () => ({
      data: null,
      error: {
        message:
          "Invalid `to` field. Please use our testing email address instead of domains like `example.com`.",
        name: "validation_error",
        statusCode: 422,
      },
      headers: null,
    }));

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.deadLettered).toBe(1);
    expect(stub.updates[0].data).toMatchObject({ status: "DEAD_LETTER" });
    expect(String(stub.updates[0].data.lastError)).toMatch(
      /^validation_error: Invalid `to` field/,
    );
  });

  it.each(["PASSWORD_RESET", "ORG_INVITATION"])(
    "dead-letters a %s row without sending: its body is redacted",
    async (emailType) => {
      const stub = makePrismaStub(makeRow({ emailType }));
      const resend = mockResend(async () => ({
        data: { id: "re-never" },
        error: null,
        headers: null,
      }));

      const result = await runEmailRetryTick({
        prisma: stub.prisma,
        resend,
        now: () => FROZEN_NOW_MS,
      });

      expect(resend.send).not.toHaveBeenCalled();
      expect(result.deadLettered).toBe(1);
      expect(stub.updates[0].data).toMatchObject({ status: "DEAD_LETTER" });
      expect(
        (stub.updates[0].data as { lastError: string }).lastError,
      ).toContain("single-use credential");
    },
  );

  it.each(["PASSWORD_RESET", "ORG_INVITATION"])(
    "puts a %s row whose send was started but never settled up for review, as possibly delivered",
    async (emailType) => {
      const stub = makePrismaStub(
        makeRow({
          emailType,
          firstAttemptAt: new Date(FROZEN_NOW_MS - 600_000),
        }),
      );
      const resend = mockResend(async () => ({
        data: { id: "re-never" },
        error: null,
        headers: null,
      }));

      const result = await runEmailRetryTick({
        prisma: stub.prisma,
        resend,
        now: () => FROZEN_NOW_MS,
      });

      expect(resend.send).not.toHaveBeenCalled();
      expect(result.deadLettered).toBe(1);
      expect(stub.updates[0].data).toMatchObject({
        status: "DEAD_LETTER",
        lastError: expect.stringMatching(/^review:delivery_unconfirmed/),
      });
    },
  );

  it("still relays a collaborator invitation, which links only to the dashboard", async () => {
    const stub = makePrismaStub(makeRow({ emailType: "collaborator_invited" }));
    const resend = mockResend(async () => ({
      data: { id: "re-collab" },
      error: null,
      headers: null,
    }));

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).toHaveBeenCalledTimes(1);
    expect(stub.updates[0].data).toMatchObject({ status: "SENT" });
  });
});

describe("runEmailRetryTick — suppression and batch outbox (#1647)", () => {
  it("dead-letters a pending row whose recipient is suppressed without a send", async () => {
    const stub = makePrismaStub(makeRow({ recipient: "Dead@Example.com" }), {
      suppressions: [{ email: "dead@example.com", reason: "COMPLAINT" }],
    });
    const resend = mockResend(async () => ({
      data: { id: "re-never" },
      error: null,
      headers: null,
    }));

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).not.toHaveBeenCalled();
    // An expected refusal: settled, but not a dead letter that pages.
    expect(result.refused).toBe(1);
    expect(result.deadLettered).toBe(0);
    expect(mockPostOpsChat).not.toHaveBeenCalled();
    expect(stub.updates[0].data).toMatchObject({
      status: "DEAD_LETTER",
      lastError: "suppressed:COMPLAINT",
    });
  });

  it("replays a PENDING batch row under its stored idempotency key and marks it SENT", async () => {
    const batch = makeBatchRow();
    const stub = makePrismaStub(makeRow({ status: "SENT" }), {
      batches: [batch],
    });
    stub.prisma.emailOutbox.findMany = vi.fn().mockResolvedValue([]);
    const batchSend = vi.fn().mockResolvedValue({
      data: { data: [{ id: "re-b1" }] },
      error: null,
      headers: null,
    });
    const resend = mockResend(async () => {
      throw new Error("single send must not run");
    }, batchSend);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(batchSend).toHaveBeenCalledWith(
      batch.payload,
      expect.objectContaining({ idempotencyKey: "NEWSLETTER_BROADCAST/abc" }),
    );
    expect(result).toMatchObject({ batchesScanned: 1, batchesSent: 1 });
    expect(stub.batchUpdates[0].data).toMatchObject({
      status: "SENT",
      attempts: 1,
      lastError: null,
    });
  });
});

describe("runEmailRetryTick — no sender", () => {
  const OLD_KEY = process.env.RESEND_API_KEY;
  beforeEach(() => {
    delete process.env.RESEND_API_KEY;
  });
  afterEach(() => {
    if (OLD_KEY === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = OLD_KEY;
  });

  it("bails cleanly (no scan) when there is no Resend sender available", async () => {
    const stub = makePrismaStub(makeRow());

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      // No `resend` injected and RESEND_API_KEY unset in the test env.
      now: () => FROZEN_NOW_MS,
    });

    expect(result.scanned).toBe(0);
    expect(result.errors[0]).toContain("RESEND_API_KEY not configured");
    expect(stub.prisma.emailOutbox.findMany).not.toHaveBeenCalled();
  });
});

describe("runEmailRetryTick — provider window anchored on the first attempt", () => {
  const HOUR = 3_600_000;
  const sent = async () => ({
    data: { id: "re-w" },
    error: null,
    headers: null,
  });

  it("sends a never-attempted row older than 24 h and stamps its first attempt", async () => {
    const stub = makePrismaStub(
      makeRow({ createdAt: new Date(FROZEN_NOW_MS - 72 * HOUR) }),
    );
    const resend = mockResend(sent);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.sent).toBe(1);
    expect(resend.send).toHaveBeenCalledTimes(1);
    expect(stub.stamps).toEqual([
      {
        // Only on the copy the run read: same recipient, attempts and unset anchor.
        where: expect.objectContaining({
          id: "fe-1",
          firstAttemptAt: null,
          attempts: 0,
          recipient: "user@example.com",
        }),
        data: { firstAttemptAt: new Date(FROZEN_NOW_MS) },
      },
    ]);
  });

  it("refuses a row first attempted 23 h ago without sending or re-stamping it", async () => {
    const stub = makePrismaStub(
      makeRow({ firstAttemptAt: new Date(FROZEN_NOW_MS - 23 * HOUR) }),
    );
    const resend = mockResend(sent);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).not.toHaveBeenCalled();
    expect(stub.stamps).toEqual([]);
    expect(result.deadLettered).toBe(1);
    expect(stub.updates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "review:provider_acceptance_unknown",
    });
  });

  it("keeps the first stamp across retries and replays under the same key inside the window", async () => {
    const row = makeRow();
    const prisma: FailedEmailStore = {
      ...noSendingStop(() => prisma),
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      emailOutbox: {
        findMany: vi.fn(async () => [{ ...row }]),
        // Mirrors the SQL CAS: a settle needs an unsettled row, a stamp an unset anchor.
        updateMany: vi.fn(async (args: Prisma.EmailOutboxUpdateManyArgs) => {
          if (args.where?.status) {
            if (row.status !== "PENDING" && row.status !== "RETRY") {
              return { count: 0 };
            }
            Object.assign(row, args.data);
            return { count: 1 };
          }
          // The anchor matches only the copy the run read: the same anchor, set or not.
          const read = args.where?.firstAttemptAt;
          const same =
            read === null
              ? row.firstAttemptAt === null
              : read instanceof Date &&
                row.firstAttemptAt?.getTime() === read.getTime();
          if (!same) return { count: 0 };
          row.firstAttemptAt = args.data.firstAttemptAt as Date;
          return { count: 1 };
        }),
      },
      emailSuppression: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      emailBatchOutbox: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(),
      },
    };
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("Resend 503"))
      .mockResolvedValueOnce({ data: { id: "re-2" }, error: null });
    const resend: RelaySender = {
      emails: { send },
      batch: { send: vi.fn() } as unknown as RelaySender["batch"],
    };

    await runEmailRetryTick({ prisma, resend, now: () => FROZEN_NOW_MS });
    const later = FROZEN_NOW_MS + 22 * HOUR;
    const second = await runEmailRetryTick({
      prisma,
      resend,
      now: () => later,
    });

    expect(second.sent).toBe(1);
    expect(row.firstAttemptAt).toEqual(new Date(FROZEN_NOW_MS));
    expect(send.mock.calls[1][1].idempotencyKey).toBe(
      send.mock.calls[0][1].idempotencyKey,
    );
  });

  it("acknowledges a recorded provider receipt without sending again", async () => {
    const stub = makePrismaStub(makeRow({ resendId: "re-accepted" }));
    const resend = mockResend(sent);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.sent).toBe(1);
    expect(resend.send).not.toHaveBeenCalled();
    expect(stub.updates[0].data).toMatchObject({ status: "SENT" });
  });
});

describe("runEmailRetryTick — attempt-time recipient recheck", () => {
  const sent = async () => ({
    data: { id: "re-p" },
    error: null,
    headers: null,
  });
  const account = (overrides: Record<string, unknown> = {}) => ({
    email: "user@example.com",
    erasedAt: null,
    role: "ADMIN" as const,
    banned: false,
    notificationPreferences: null,
    ...overrides,
  });

  beforeEach(() => mockPostOpsChat.mockClear());

  it("dead-letters a row whose account turned the category off, without paging", async () => {
    const stub = makePrismaStub(
      makeRow({ deliveryUserId: "u1", deliveryCategory: "PAYMENTS" }),
    );
    vi.mocked(stub.prisma.user.findUnique, { deep: true }).mockResolvedValue(
      account({
        notificationPreferences: {
          allNotifications: true,
          emailEnabled: true,
          appointmentReminders: true,
          paymentNotifications: false,
          mentorshipAlerts: true,
          trialNotifications: true,
          supportUpdates: true,
          feedbackAlerts: true,
          orgBillingAlerts: true,
          orgMembershipAlerts: true,
          orgProgramAlerts: true,
        },
      }),
    );
    const resend = mockResend(sent);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).not.toHaveBeenCalled();
    expect(stub.stamps).toEqual([]);
    expect(result).toMatchObject({ refused: 1, deadLettered: 0 });
    expect(stub.updates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "policy:preference_changed",
    });
    expect(mockPostOpsChat).not.toHaveBeenCalled();
  });

  it("dead-letters an admin digest whose recipient is no longer an active ADMIN, and never retries it", async () => {
    const stub = makePrismaStub(
      makeRow({
        emailType: "LARGE_ACTION_DIGEST",
        deliveryUserId: "u1",
        deliveryCategory: null,
      }),
    );
    vi.mocked(stub.prisma.user.findUnique, { deep: true }).mockResolvedValue(
      account({ role: "STAFF", banned: false }),
    );
    const resend = mockResend(sent);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).not.toHaveBeenCalled();
    expect(result).toMatchObject({ refused: 1 });
    expect(stub.updates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "policy:recipient_not_admin",
    });
  });

  it("sends a required notice whatever the optional switches say", async () => {
    const stub = makePrismaStub(
      makeRow({ deliveryUserId: "u1", deliveryCategory: null }),
    );
    vi.mocked(stub.prisma.user.findUnique, { deep: true }).mockResolvedValue(
      account({
        notificationPreferences: {
          allNotifications: false,
          emailEnabled: false,
          appointmentReminders: false,
          paymentNotifications: false,
          mentorshipAlerts: false,
          trialNotifications: false,
          supportUpdates: false,
          feedbackAlerts: false,
          orgBillingAlerts: false,
          orgMembershipAlerts: false,
          orgProgramAlerts: false,
        },
      }),
    );
    const resend = mockResend(sent);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.sent).toBe(1);
    expect(stub.prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "u1" } }),
    );
  });

  it("rechecks suppression for the row immediately before its send", async () => {
    const stub = makePrismaStub(makeRow({ recipient: " User@Example.com" }));
    const resend = mockResend(sent);

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(stub.prisma.emailSuppression.findUnique).toHaveBeenCalledWith({
      where: { email: "user@example.com" },
      select: { reason: true },
    });
    expect(resend.send).toHaveBeenCalledTimes(1);
  });

  it("leaves the row pending and reports once when the account cannot be read", async () => {
    const stub = makePrismaStub(
      makeRow({ deliveryUserId: "u1", deliveryCategory: "PAYMENTS" }),
    );
    vi.mocked(stub.prisma.user.findUnique, {
      deep: true,
    }).mockRejectedValueOnce(new Error("pool unavailable"));
    const resend = mockResend(sent);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).not.toHaveBeenCalled();
    expect(stub.updates).toEqual([]);
    expect(stub.stamps).toEqual([]);
    expect(result.errors).toEqual([
      "1 email(s) left pending: recipient recheck failed (pool unavailable)",
    ]);
  });
});

describe("runEmailRetryTick — a lease lost during the pre-send rechecks", () => {
  const accepted = async () => ({
    data: { id: "re-1" },
    error: null,
    headers: null,
  });

  it("starts no single send once the lease aborts during the recipient recheck", async () => {
    const stub = makePrismaStub(makeRow());
    const lease = new AbortController();
    stub.prisma.emailSuppression.findUnique = vi.fn(async () => {
      lease.abort();
      return null;
    });
    const resend = mockResend(accepted);

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
      signal: lease.signal,
    });

    expect(resend.send).not.toHaveBeenCalled();
  });

  it("starts no batch send once the lease aborts during the suppression recheck", async () => {
    const stub = makePrismaStub(makeRow({ status: "SENT" }), {
      batches: [makeBatchRow()],
    });
    stub.prisma.emailOutbox.findMany = vi.fn().mockResolvedValue([]);
    const lease = new AbortController();
    stub.prisma.emailSuppression.findMany = vi.fn(async () => {
      lease.abort();
      return [];
    });
    const batchSend = vi.fn();
    const resend = mockResend(accepted, batchSend);

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
      signal: lease.signal,
    });

    expect(batchSend).not.toHaveBeenCalled();
  });

  // The anchor stamp is the one write filtered on an unset anchor; the lease is lost there.
  const losesLeaseAtStamp = <
    A extends { where?: { firstAttemptAt?: unknown } },
  >(
    write: (args: A) => Promise<Prisma.BatchPayload>,
    lease: AbortController,
  ) =>
    vi.fn(async (args: A) => {
      if (args.where?.firstAttemptAt === null) lease.abort();
      return write(args);
    });
  const anchorWrites = (at: Date, id: string) => [
    {
      where: expect.objectContaining({ id, firstAttemptAt: null }),
      data: { firstAttemptAt: at },
    },
    { where: { id, firstAttemptAt: at }, data: { firstAttemptAt: null } },
  ];

  it("starts no single send once the lease is lost at the anchor stamp, and clears only that anchor", async () => {
    const stub = makePrismaStub(makeRow());
    const lease = new AbortController();
    stub.prisma.emailOutbox.updateMany = losesLeaseAtStamp(
      stub.prisma.emailOutbox.updateMany,
      lease,
    );
    const resend = mockResend(accepted);

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
      signal: lease.signal,
    });

    expect(resend.send).not.toHaveBeenCalled();
    expect(stub.stamps).toEqual(anchorWrites(new Date(FROZEN_NOW_MS), "fe-1"));
  });

  it("starts no batch send once the lease is lost at the anchor stamp, and clears only that anchor", async () => {
    const stub = makePrismaStub(makeRow(), { batches: [makeBatchRow()] });
    stub.prisma.emailOutbox.findMany = vi.fn().mockResolvedValue([]);
    const lease = new AbortController();
    stub.prisma.emailBatchOutbox.updateMany = losesLeaseAtStamp(
      stub.prisma.emailBatchOutbox.updateMany,
      lease,
    );
    const batchSend = vi.fn();

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend: mockResend(accepted, batchSend),
      now: () => FROZEN_NOW_MS,
      signal: lease.signal,
    });

    expect(batchSend).not.toHaveBeenCalled();
    expect(stub.batchStamps).toEqual(
      anchorWrites(new Date(FROZEN_NOW_MS), "feb-1"),
    );
  });
});

describe("runEmailRetryTick — batch replay safety", () => {
  const HOUR = 3_600_000;
  const twoRecipients = [
    { from: "a@x", to: "keep@y", subject: "s", html: "<p/>" },
    { from: "a@x", to: "Gone@Y", subject: "s", html: "<p/>" },
  ];
  function batchStub(
    batch: EmailBatchOutbox,
    suppressions: Pick<EmailSuppression, "email" | "reason">[] = [],
  ) {
    const stub = makePrismaStub(makeRow(), {
      batches: [batch],
      suppressions,
    });
    stub.prisma.emailOutbox.findMany = vi.fn().mockResolvedValue([]);
    const batchSend = vi.fn().mockResolvedValue({
      data: { data: [{ id: "re-b" }] },
      error: null,
      headers: null,
    });
    const resend = mockResend(async () => {
      throw new Error("single send must not run");
    }, batchSend);
    return { ...stub, batchSend, resend };
  }

  it("dead-letters a malformed stored payload before calling the vendor", async () => {
    const t = batchStub(makeBatchRow({ payload: [{ to: "b@y" }] }));

    const result = await runEmailRetryTick({
      prisma: t.prisma,
      resend: t.resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(t.batchSend).not.toHaveBeenCalled();
    expect(result.batchesDeadLettered).toBe(1);
    expect(t.batchUpdates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "invalid batch payload",
    });
  });

  it("sends a never-attempted batch older than 24 h and stamps it first", async () => {
    const t = batchStub(
      makeBatchRow({ createdAt: new Date(FROZEN_NOW_MS - 72 * HOUR) }),
    );

    const result = await runEmailRetryTick({
      prisma: t.prisma,
      resend: t.resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.batchesSent).toBe(1);
    expect(t.batchStamps).toEqual([
      {
        // Only on the payload the run read: an erasure that narrowed it since matches nothing.
        where: expect.objectContaining({
          id: "feb-1",
          firstAttemptAt: null,
          payload: { equals: makeBatchRow().payload },
        }),
        data: { firstAttemptAt: new Date(FROZEN_NOW_MS) },
      },
    ]);
  });

  it("refuses a batch first attempted 23 h ago and keeps its payload and key", async () => {
    const batch = makeBatchRow({
      firstAttemptAt: new Date(FROZEN_NOW_MS - 23 * HOUR),
    });
    const t = batchStub(batch);

    const result = await runEmailRetryTick({
      prisma: t.prisma,
      resend: t.resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(t.batchSend).not.toHaveBeenCalled();
    expect(result.batchesDeadLettered).toBe(1);
    expect(t.batchUpdates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "review:provider_acceptance_unknown",
    });
    expect(t.batchStamps).toEqual([]);
  });

  it("drops a newly suppressed recipient from a never-attempted batch, storing the narrowed payload with the stamp", async () => {
    const t = batchStub(makeBatchRow({ payload: twoRecipients }), [
      { email: "gone@y", reason: "HARD_BOUNCE" },
    ]);

    const result = await runEmailRetryTick({
      prisma: t.prisma,
      resend: t.resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(result.batchesSent).toBe(1);
    expect(t.batchStamps).toEqual([
      {
        where: expect.objectContaining({
          id: "feb-1",
          firstAttemptAt: null,
          payload: { equals: twoRecipients },
        }),
        data: {
          firstAttemptAt: new Date(FROZEN_NOW_MS),
          payload: [twoRecipients[0]],
        },
      },
    ]);
    expect(t.batchSend).toHaveBeenCalledWith(
      [twoRecipients[0]],
      expect.objectContaining({ idempotencyKey: "NEWSLETTER_BROADCAST/abc" }),
    );
  });

  it("does not narrow a batch the provider may already have accepted", async () => {
    const t = batchStub(
      makeBatchRow({
        payload: twoRecipients,
        firstAttemptAt: new Date(FROZEN_NOW_MS - HOUR),
      }),
      [{ email: "gone@y", reason: "COMPLAINT" }],
    );

    const result = await runEmailRetryTick({
      prisma: t.prisma,
      resend: t.resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(t.batchSend).not.toHaveBeenCalled();
    expect(result.batchesDeadLettered).toBe(1);
    expect(t.batchUpdates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "review:batch_recipient_suppressed",
    });
  });

  it("settles a batch whose every recipient is now suppressed as an expected refusal", async () => {
    const t = batchStub(makeBatchRow(), [{ email: "b@y", reason: "MANUAL" }]);

    const result = await runEmailRetryTick({
      prisma: t.prisma,
      resend: t.resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(t.batchSend).not.toHaveBeenCalled();
    expect(result).toMatchObject({ refused: 1, batchesDeadLettered: 0 });
    expect(t.batchUpdates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "suppressed:all_recipients",
    });
  });
});

describe("runEmailRetryTick — conditional settles", () => {
  it("never overwrites a row another attempt settled while this send was in flight", async () => {
    const stub = makePrismaStub(makeRow());
    // The inline attempt marks the row SENT first, so every settle misses.
    stub.prisma.emailOutbox.updateMany = vi.fn(
      async (args: Prisma.EmailOutboxUpdateManyArgs) => {
        if (args.where?.status) stub.updates.push(args);
        return { count: args.where?.status ? 0 : 1 };
      },
    );
    const resend = mockResend(async () => {
      throw new Error("Resend 503");
    });

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    // The attempts it read: a newer attempt's outcome is never overwritten either.
    expect(stub.updates[0].where).toEqual({
      id: "fe-1",
      status: { in: ["PENDING", "RETRY"] },
      attempts: 0,
    });
    expect(result).toMatchObject({ sent: 0, retried: 0, deadLettered: 0 });
  });

  it("filters every batch settle on an unsettled status", async () => {
    const stub = makePrismaStub(makeRow(), {
      batches: [makeBatchRow({ sentAt: new Date(FROZEN_NOW_MS) })],
    });
    stub.prisma.emailOutbox.findMany = vi.fn().mockResolvedValue([]);

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend: mockResend(async () => ({
        data: { id: "re-unused" },
        error: null,
        headers: null,
      })),
      now: () => FROZEN_NOW_MS,
    });

    expect(stub.batchUpdates[0].where).toMatchObject({
      status: { in: ["PENDING", "RETRY"] },
    });
  });
});

describe("runEmailRetryTick — the account-wide sending stop", () => {
  type ErrorName = NonNullable<CreateEmailResponse["error"]>["name"];
  const refusal =
    (name: ErrorName | string, headers: Record<string, string> | null = null) =>
    async (): Promise<CreateEmailResponse> => ({
      data: null,
      error: {
        name: name as ErrorName,
        statusCode: 429,
        message: `${name} reached`,
      },
      headers,
    });
  // Twenty due rows: an organisation-funded booking's confirmation first, a
  // co-presenter notice and a credential row among the rest.
  const dueRows = () => [
    makeRow({ id: "fe-org", emailType: "APPOINTMENT_BOOKED", attempts: 2 }),
    makeRow({ id: "fe-co", emailType: "collaborator_accepted" }),
    makeRow({ id: "fe-cred", emailType: "PASSWORD_RESET" }),
    ...Array.from({ length: 17 }, (_, i) => makeRow({ id: `fe-${i}` })),
  ];
  const tick = (stub: ReturnType<typeof makePrismaStub>, resend: RelaySender) =>
    runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });
  const unsettled = { in: ["PENDING", "RETRY"] };

  beforeEach(() => {
    mockCaptureMessage.mockClear();
    mockPostOpsChat.mockClear();
  });

  it("while it holds, makes no call, settles receipts and expires sends past 23 hours, and touches nothing else", async () => {
    const dayAgo = new Date(FROZEN_NOW_MS - 24 * 3_600_000);
    const stub = makePrismaStub(makeRow(), {
      rows: [
        makeRow({ id: "fe-receipt", resendId: "re-1" }),
        makeRow({ id: "fe-expired", firstAttemptAt: dayAgo }),
        makeRow({ id: "fe-waiting" }),
      ],
      batches: [makeBatchRow({ firstAttemptAt: dayAgo })],
      stop: dailyStop(),
    });
    const batchSend = vi.fn();
    const resend = mockResend(refusal("daily_quota_exceeded"), batchSend);

    const result = await tick(stub, resend);

    expect(resend.send).not.toHaveBeenCalled();
    expect(batchSend).not.toHaveBeenCalled();
    expect(stub.stop.emailSendingStop.findUnique).toHaveBeenCalledTimes(1);
    expect(stub.updates.map((u) => [u.where?.id, u.data])).toEqual([
      ["fe-receipt", expect.objectContaining({ status: "SENT" })],
      [
        "fe-expired",
        {
          status: "DEAD_LETTER",
          lastError: "review:provider_acceptance_unknown",
        },
      ],
    ]);
    expect(stub.batchUpdates[0].data).toEqual({
      status: "DEAD_LETTER",
      lastError: "review:provider_acceptance_unknown",
    });
    expect(result).toMatchObject({ stoppedBy: "quota_daily", sent: 1 });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it("makes no trial claim for a batch whose every recipient is suppressed", async () => {
    const stub = makePrismaStub(makeRow(), {
      batches: [makeBatchRow()],
      suppressions: [{ email: "b@y", reason: "HARD_BOUNCE" }],
      stop: dailyStop(new Date(FROZEN_NOW_MS - 1_000)),
    });
    stub.prisma.emailOutbox.findMany = vi.fn().mockResolvedValue([]);
    const batchSend = vi.fn();

    await tick(stub, mockResend(vi.fn(), batchSend));

    expect(batchSend).not.toHaveBeenCalled();
    expect(stub.stop.current()).toMatchObject({ trialUntil: null });
  });

  it("releases its trial claim when the anchor cannot be written and no call is made", async () => {
    const stub = makePrismaStub(makeRow(), {
      stop: dailyStop(new Date(FROZEN_NOW_MS - 1_000)),
    });
    const write = stub.prisma.emailOutbox.updateMany;
    stub.prisma.emailOutbox.updateMany = vi.fn(
      async (args: Prisma.EmailOutboxUpdateManyArgs) => {
        if (args.where?.firstAttemptAt === null) throw new Error("lost");
        return write(args);
      },
    );
    const resend = mockResend(async () => ({
      data: { id: "re-1" },
      error: null,
      headers: null,
    }));

    await tick(stub, resend);

    expect(resend.send).not.toHaveBeenCalled();
    expect(stub.stop.current()).toMatchObject({ trialUntil: null });
  });

  it.each<[ErrorName, string, string, string]>([
    [
      "daily_quota_exceeded",
      "DAILY_QUOTA",
      "daily",
      "2026-06-17T00:00:00.000Z",
    ],
    [
      "monthly_quota_exceeded",
      "MONTHLY_QUOTA",
      "monthly",
      "2026-06-16T13:00:00.000Z",
    ],
  ])(
    "%s writes the stop, holds the row without an attempt and the queue behind it, and stops the run",
    async (name, reason, period, until) => {
      const stub = makePrismaStub(makeRow(), {
        rows: dueRows(),
        batches: [makeBatchRow()],
      });
      const batchSend = vi.fn();
      const resend = mockResend(refusal(name), batchSend);

      const result = await tick(stub, resend);

      expect(resend.send).toHaveBeenCalledTimes(1);
      expect(batchSend).not.toHaveBeenCalled();
      expect(stub.stop.current()).toMatchObject({
        reason,
        until: new Date(until),
        refusal: `${name}: ${name} reached`,
      });
      const [held, ...queued] = stub.updates;
      expect(held).toEqual({
        where: { id: "fe-org", status: unsettled, attempts: 2 },
        data: {
          status: "RETRY",
          nextRetryAt: new Date(until),
          lastError: `stopped:${reason.toLowerCase()}: ${name}: ${name} reached`,
          firstAttemptAt: null,
        },
      });
      // The queue behind it, one write per tier, each lower tier a second later.
      expect(queued.map((write) => write.data)).toEqual(
        [0, 1_000, 2_000].map((ms) => ({
          nextRetryAt: new Date(new Date(until).getTime() + ms),
        })),
      );
      expect(queued.map((write) => write.where?.AND)).toEqual([
        [HELD_TIER_WHERE.REQUIRED],
        [HELD_TIER_WHERE.OPTIONAL],
        [HELD_TIER_WHERE.CAMPAIGN],
      ]);
      expect(queued[0].where).toMatchObject({
        status: unsettled,
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lt: new Date(until) } }],
      });
      expect(stub.updates).toHaveLength(4);
      expect(result).toMatchObject({
        held: 4,
        retried: 0,
        deadLettered: 0,
        stoppedBy:
          name === "daily_quota_exceeded" ? "quota_daily" : "quota_monthly",
      });
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
        fingerprint: ["email-quota", period],
      });
      expect(mockPostOpsChat).toHaveBeenCalledTimes(1);
      expect(mockPostOpsChat.mock.calls[0][0]).toContain(until);
    },
  );

  it("holds to the midnight after the refusal when the tick began before midnight", async () => {
    const stub = makePrismaStub(makeRow(), { rows: dueRows() });
    const now = vi
      .fn()
      .mockReturnValueOnce(Date.parse("2026-06-16T23:59:59Z"))
      .mockReturnValue(Date.parse("2026-06-17T00:00:02Z"));

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend: mockResend(refusal("daily_quota_exceeded")),
      now,
    });

    const nextReset = new Date("2026-06-18T00:00:00Z");
    expect(stub.stop.current()?.until).toEqual(nextReset);
    expect(stub.updates[0].data).toMatchObject({ nextRetryAt: nextReset });
  });

  it("pauses for a named rate limit's Retry-After without spending an attempt, and pages no one", async () => {
    const stub = makePrismaStub(makeRow(), { rows: dueRows() });
    const resend = mockResend(
      refusal("rate_limit_exceeded", { "retry-after": "2" }),
    );

    const result = await tick(stub, resend);

    const until = new Date(FROZEN_NOW_MS + 2_000);
    expect(resend.send).toHaveBeenCalledTimes(1);
    expect(stub.stop.current()).toMatchObject({ reason: "RATE_LIMIT", until });
    expect(stub.updates[0]).toEqual({
      where: { id: "fe-org", status: unsettled, attempts: 2 },
      data: {
        status: "RETRY",
        nextRetryAt: until,
        lastError:
          "stopped:rate_limit: rate_limit_exceeded: rate_limit_exceeded reached",
        firstAttemptAt: null,
      },
    });
    expect(result).toMatchObject({ retried: 0, stoppedBy: "rate_limited" });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    expect(mockPostOpsChat).not.toHaveBeenCalled();
  });

  it("pauses five minutes for an unknown 429 and counts the attempt, so it still ends after the usual attempts", async () => {
    const stub = makePrismaStub(makeRow(), {
      rows: [makeRow({ attempts: 4 })],
    });

    const result = await tick(stub, mockResend(refusal("some_new_limit")));

    expect(stub.stop.current()).toMatchObject({
      reason: "RATE_LIMIT",
      until: new Date(FROZEN_NOW_MS + 5 * 60_000),
    });
    expect(stub.updates[0].data).toMatchObject({
      status: "DEAD_LETTER",
      attempts: 5,
    });
    expect(result).toMatchObject({
      deadLettered: 1,
      stoppedBy: "rate_limited",
    });
  });

  it("dead-letters an unknown 409 at once as a refusal for staff", async () => {
    const stub = makePrismaStub(makeRow());
    const resend = mockResend(async () => ({
      data: null,
      error: {
        name: "resource_locked" as ErrorName,
        statusCode: 409,
        message: "locked",
      },
      headers: null,
    }));

    const result = await tick(stub, resend);

    expect(stub.updates[0].data).toMatchObject({
      status: "DEAD_LETTER",
      attempts: 1,
    });
    expect(result.deadLettered).toBe(1);
    expect(stub.stop.current()).toBeNull();
  });

  it("dead-letters an idempotency mismatch for review, once per run under its own fingerprint", async () => {
    const rows = [makeRow({ id: "fe-m1" }), makeRow({ id: "fe-m2" })];
    const stub = makePrismaStub(rows[0], { rows, batches: [makeBatchRow()] });
    const mismatch = async () => ({
      data: null,
      error: {
        name: "invalid_idempotent_request" as ErrorName,
        statusCode: 409,
        message: "Same idempotency key used with a different request payload",
      },
      headers: null,
    });
    const resend = mockResend(mismatch, vi.fn(mismatch));

    const result = await tick(stub, resend);

    expect(stub.updates.map((u) => u.data)).toEqual([
      {
        status: "DEAD_LETTER",
        attempts: 1,
        lastError: expect.stringMatching(
          /^review:idempotency_mismatch: invalid_idempotent_request: /,
        ),
      },
      expect.objectContaining({ status: "DEAD_LETTER" }),
    ]);
    expect(stub.batchUpdates[0].data).toMatchObject({
      status: "DEAD_LETTER",
      lastError: expect.stringMatching(/^review:idempotency_mismatch: /),
    });
    expect(result).toMatchObject({ deadLettered: 2, batchesDeadLettered: 1 });
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-idempotency-mismatch", "invalid_idempotent_request"],
    });
  });

  it("holds a legacy batch at four attempts on a quota refusal instead of dead-lettering it", async () => {
    const stub = makePrismaStub(makeRow(), {
      batches: [makeBatchRow({ attempts: 4 })],
    });
    stub.prisma.emailOutbox.findMany = vi.fn().mockResolvedValue([]);
    const batchSend = vi.fn(refusal("daily_quota_exceeded"));

    const result = await tick(stub, mockResend(vi.fn(), batchSend));

    expect(batchSend).toHaveBeenCalledTimes(1);
    expect(stub.batchUpdates[0]).toEqual({
      where: { id: "feb-1", status: unsettled, attempts: 4 },
      data: {
        status: "RETRY",
        nextRetryAt: new Date("2026-06-17T00:00:00.000Z"),
        lastError:
          "stopped:daily_quota: daily_quota_exceeded: daily_quota_exceeded reached",
        // Resend refused it outright, so the anchor this call wrote goes too.
        firstAttemptAt: null,
      },
    });
    expect(result).toMatchObject({
      batchesDeadLettered: 0,
      stoppedBy: "quota_daily",
    });
  });

  it("reports a run's terminal refusal and its quota stop in one event", async () => {
    const stub = makePrismaStub(makeRow(), {
      rows: [makeRow({ id: "fe-bad" }), makeRow({ id: "fe-next" })],
    });
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: {
          name: "invalid_from_address",
          statusCode: 422,
          message: "bad",
        },
        headers: null,
      })
      .mockImplementationOnce(refusal("daily_quota_exceeded"));

    await runEmailRetryTick({
      prisma: stub.prisma,
      resend: { emails: { send }, batch: { send: vi.fn() } },
      now: () => FROZEN_NOW_MS,
    });

    expect(send).toHaveBeenCalledTimes(2);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-retry-terminal", "invalid_from_address"],
      extra: { alsoReported: [expect.stringContaining("daily sending quota")] },
    });
  });

  it("makes the first send past the deadline the one trial, and its success ends the stop", async () => {
    const stub = makePrismaStub(makeRow(), {
      rows: [makeRow({ id: "fe-a" }), makeRow({ id: "fe-b" })],
      stop: dailyStop(new Date(FROZEN_NOW_MS - 1_000)),
    });
    const resend = mockResend(async () => ({
      data: { id: "re-ok" },
      error: null,
      headers: null,
    }));

    const result = await tick(stub, resend);

    expect(result.sent).toBe(2);
    // The claim; the recording of the accepted send ends the stop.
    expect(stub.stop.emailSendingStop.updateMany).toHaveBeenCalledTimes(1);
    expect(stub.stop.current()).toBeNull();
  });

  it.each([
    ["a trial", () => dailyStop(new Date(FROZEN_NOW_MS - 1_000))],
    ["an ordinary send, with no stop at its gate", () => undefined],
  ])(
    "makes no call when a refusal commits before %s's last check",
    async (_, initial) => {
      const stub = makePrismaStub(makeRow(), { stop: initial() });
      const read = stub.stop.$queryRaw.getMockImplementation();
      // Another sender's refusal commits just before the admission read.
      stub.stop.$queryRaw.mockImplementationOnce(async (sql, ...values) => {
        await recordSendingStop(
          stub.stop,
          dailyStop(new Date(FROZEN_NOW_MS + 3_600_000)),
        );
        return read ? read(sql, ...values) : [];
      });
      const resend = mockResend(async () => ({
        data: { id: "re-ok" },
        error: null,
        headers: null,
      }));

      await tick(stub, resend);

      expect(resend.send).not.toHaveBeenCalled();
      expect(stub.stamps).toEqual([]);
    },
  );

  it("keeps an anchor this call did not set, and one an ambiguous answer set", async () => {
    const earlier = new Date(FROZEN_NOW_MS - 3_600_000);
    const anchored = makePrismaStub(makeRow({ firstAttemptAt: earlier }));
    anchored.prisma.emailOutbox.updateMany = vi.fn(
      async (args: Prisma.EmailOutboxUpdateManyArgs) => {
        if (args.where?.status) anchored.updates.push(args);
        // The anchor write confirms the copy read; it re-sets the earlier anchor, never a new one.
        return { count: 1 };
      },
    );
    await tick(anchored, mockResend(refusal("daily_quota_exceeded")));
    expect(anchored.updates[0].data).not.toHaveProperty("firstAttemptAt");

    const timedOut = makePrismaStub(makeRow());
    await tick(
      timedOut,
      mockResend(async () => {
        throw new DOMException("aborted", "TimeoutError");
      }),
    );
    expect(timedOut.updates[0].data).toMatchObject({ attempts: 1 });
    expect(timedOut.updates[0].data).not.toHaveProperty("firstAttemptAt");
  });
});

describe("runEmailRetryTick — quota reserves", () => {
  const reset = new Date("2026-06-17T00:00:00Z");
  const ok = async (): Promise<CreateEmailResponse> => ({
    data: { id: "re-ok" },
    error: null,
    headers: null,
  });

  it("holds a row whose tier is past its line until the reset, without a call, and still sends the higher tier behind it", async () => {
    const stub = makePrismaStub(makeRow(), {
      rows: [
        makeRow({
          id: "fe-optional",
          emailType: "APPOINTMENT_BOOKED",
          deliveryCategory: "APPOINTMENTS",
        }),
        makeRow({ id: "fe-required" }),
      ],
      usage: { dailyUsed: 80, dailyLimit: 100, dailyResetsAt: reset },
    });
    const resend = mockResend(ok);

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.send).toHaveBeenCalledTimes(1);
    expect(resend.send.mock.calls[0][1].idempotencyKey).toContain(
      "fe-required",
    );
    expect(stub.updates[0]).toEqual({
      where: {
        id: "fe-optional",
        status: { in: ["PENDING", "RETRY"] },
        attempts: 0,
      },
      data: {
        nextRetryAt: new Date(reset.getTime() + 1_000),
        lastError: "reserved:optional: daily quota 80 of 100 used",
      },
    });
    expect(stub.stamps.map((s) => s.where?.id)).toEqual(["fe-required"]);
    expect(result).toMatchObject({ reserved: 1, sent: 1, stoppedBy: null });
    expect(stub.stop.emailSendingStop.updateMany).not.toHaveBeenCalled();
  });

  it("gives up a usage read that stalls after 3 s, aborting it, and sends on", async () => {
    vi.useFakeTimers();
    try {
      const stub = makePrismaStub(makeRow());
      const get = vi.fn(
        (options?: { signal?: AbortSignal }) =>
          new Promise<never>((_, reject) =>
            options?.signal?.addEventListener("abort", () =>
              reject(options.signal?.reason),
            ),
          ),
      );
      const resend = { ...mockResend(ok), usage: { get } };

      const run = runEmailRetryTick({
        prisma: stub.prisma,
        resend,
        now: () => FROZEN_NOW_MS,
      });
      await vi.advanceTimersByTimeAsync(USAGE_READ_MS - 1);
      expect(resend.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const result = await run;

      expect(get.mock.calls[0][0]?.signal?.aborted).toBe(true);
      expect(result.usageUnread).toBe(
        "usage read gave no answer within 3000 ms",
      );
      expect(result.sent).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the stored numbers and the reserve when the run's usage read fails, notes it once without failing the run, and sends on", async () => {
    const stub = makePrismaStub(makeRow(), {
      rows: [
        makeRow({
          id: "fe-optional",
          emailType: "APPOINTMENT_BOOKED",
          deliveryCategory: "APPOINTMENTS",
        }),
        makeRow({ id: "fe-required" }),
      ],
      usage: { dailyUsed: 80, dailyLimit: 100, dailyResetsAt: reset },
    });
    const resend = {
      ...mockResend(ok),
      usage: { get: vi.fn().mockRejectedValue(new Error("network down")) },
    };

    const result = await runEmailRetryTick({
      prisma: stub.prisma,
      resend,
      now: () => FROZEN_NOW_MS,
    });

    expect(resend.usage.get).toHaveBeenCalledTimes(1);
    // The first statement is the admission read before a call: the failed read recorded nothing.
    expect(stub.stop.$queryRaw.mock.calls[0]?.[0].join("?")).toContain(
      "FOR SHARE",
    );
    expect(await stub.stop.emailSendingStop.findUnique()).toMatchObject({
      dailyUsed: 80,
      dailyLimit: 100,
    });
    expect(result).toMatchObject({
      usageUnread: "network down",
      errors: [],
      reserved: 1,
      sent: 1,
    });
    expect(stub.updates[0]).toMatchObject({
      where: { id: "fe-optional" },
      data: { lastError: "reserved:optional: daily quota 80 of 100 used" },
    });
  });
});

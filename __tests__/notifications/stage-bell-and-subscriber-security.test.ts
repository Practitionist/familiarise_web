/**
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockAttemptTrigger = vi.hoisted(() => vi.fn());
const mockAttemptStaged = vi.hoisted(() => vi.fn());
const mockCaptureException = vi.hoisted(() => vi.fn());

vi.mock("next/server", async () => ({
  ...(await vi.importActual<typeof import("next/server")>("next/server")),
  after: vi.fn(() => {
    throw new Error("after() called outside request scope");
  }),
}));

vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    notificationOutbox: {
      upsert: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
}));

vi.mock("../../lib/email/send-to-recipients", () => ({
  attemptStaged: (...args: unknown[]) => mockAttemptStaged(...args),
}));

vi.mock("../../lib/novu/outbox", async () => {
  const actual = await vi.importActual<typeof import("../../lib/novu/outbox")>(
    "../../lib/novu/outbox",
  );
  return {
    ...actual,
    attemptTrigger: (...args: unknown[]) => mockAttemptTrigger(...args),
  };
});

import { createHmac } from "node:crypto";
import { stageBell } from "@/lib/novu/stage-bell";
import { computeSubscriberHash } from "@/lib/novu/subscriber";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import type { StagedTrigger } from "@/lib/novu/outbox";

const OLD_DEV_KEY = process.env.NOVU_DEVELOPMENT_KEY;
const OLD_PROD_KEY = process.env.NOVU_PRODUCTION_KEY;
const OLD_SENTRY_ENV = process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  if (OLD_DEV_KEY === undefined) delete process.env.NOVU_DEVELOPMENT_KEY;
  else process.env.NOVU_DEVELOPMENT_KEY = OLD_DEV_KEY;

  if (OLD_PROD_KEY === undefined) delete process.env.NOVU_PRODUCTION_KEY;
  else process.env.NOVU_PRODUCTION_KEY = OLD_PROD_KEY;

  if (OLD_SENTRY_ENV === undefined) {
    delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
  } else {
    process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = OLD_SENTRY_ENV;
  }
});

describe("1. stageBell(tx, ...) preference gating", () => {
  it("never schedules a delayed survey earlier than its explicit receipt window", async () => {
    const tx = {
      user: {
        findMany: vi.fn(async () => [
          {
            id: "recipient",
            timezone: "UTC",
            notificationPreferences: {
              allNotifications: true,
              inAppEnabled: true,
            },
          },
        ]),
      },
      notificationOutbox: {
        upsert: vi.fn(async function ({ create }) {
          return { id: "scheduled", ...create };
        }),
      },
    };
    const notBeforeAt = new Date(Date.now() + 24 * 3_600_000);
    await stageBell(tx as never, {
      workflowId: "support-ticket-update",
      recipients: ["recipient"],
      payload: { ticketId: "case", status: "Resolved" },
      dedupeKey: "survey",
      notBeforeAt,
    });
    expect(tx.notificationOutbox.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ notBeforeAt }),
      }),
    );
  });

  it("filters out erased, allNotifications:false, inAppEnabled:false, and muted categories, stages with no deferral, and returns null when all opt out", async () => {
    const txFindMany = vi.fn().mockResolvedValue([
      {
        id: "u_allowed",
        notificationPreferences: {
          allNotifications: true,
          inAppEnabled: true,
          paymentNotifications: true,
        },
      },
      {
        id: "u_erased",
        erasedAt: new Date(),
        notificationPreferences: { allNotifications: true, inAppEnabled: true },
      },
      {
        id: "u_all_off",
        notificationPreferences: {
          allNotifications: false,
          inAppEnabled: true,
        },
      },
      {
        id: "u_inapp_off",
        notificationPreferences: {
          allNotifications: true,
          inAppEnabled: false,
        },
      },
      {
        id: "u_cat_muted",
        notificationPreferences: {
          allNotifications: true,
          inAppEnabled: true,
          paymentNotifications: false,
        },
      },
    ]);
    const txUpsert = vi.fn().mockImplementation(async function (args) {
      return {
        id: "nx-staged-1",
        ...args.create,
      };
    });
    const tx = {
      user: { findMany: txFindMany },
      notificationOutbox: { upsert: txUpsert },
    } as never;

    const staged = await stageBell(tx, {
      workflowId: "payment-success",
      recipients: [
        "u_allowed",
        "u_erased",
        "u_all_off",
        "u_inapp_off",
        "u_cat_muted",
      ],
      payload: { paymentId: "pay-99", dashboardUrl: "/dashboard" },
      dedupeKey: "pay-99",
      entityRef: "payment:pay-99",
    });

    expect(txFindMany).toHaveBeenCalledTimes(1);
    expect(txUpsert).toHaveBeenCalledTimes(1);
    expect(staged).not.toBeNull();
    expect(staged?.recipients).toEqual(["u_allowed"]);
    expect(staged?.kind).toBe("SINGLE");
    expect(staged?.notBeforeAt).toBeNull();

    // When all recipients opt out, stageBell returns null without writing to NotificationOutbox
    txUpsert.mockClear();
    txFindMany.mockResolvedValueOnce([
      {
        id: "u_all_off",
        notificationPreferences: { allNotifications: false },
      },
      {
        id: "u_inapp_off",
        notificationPreferences: { inAppEnabled: false },
      },
    ]);

    const skipped = await stageBell(tx, {
      workflowId: "payment-success",
      recipients: ["u_all_off", "u_inapp_off"],
      payload: { paymentId: "pay-100", dashboardUrl: "/dashboard" },
      dedupeKey: "pay-100",
    });

    expect(skipped).toBeNull();
    expect(txUpsert).not.toHaveBeenCalled();
  });
});

describe("2. computeSubscriberHash(subscriberId) HMAC-SHA256 digest", () => {
  it("generates deterministic HMAC-SHA256 hex digest using the active NOVU_*_KEY", () => {
    delete process.env.NOVU_DEVELOPMENT_KEY;
    delete process.env.NOVU_PRODUCTION_KEY;
    expect(computeSubscriberHash("user_123")).toBeUndefined();

    process.env.NOVU_DEVELOPMENT_KEY = "sk_dev_hmac_test_key";
    process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "development";
    const expectedDev = createHmac("sha256", "sk_dev_hmac_test_key")
      .update("user_123")
      .digest("hex");

    expect(computeSubscriberHash("user_123")).toBe(expectedDev);
    expect(computeSubscriberHash("user_123")).toBe(expectedDev);
    expect(computeSubscriberHash("user_456")).not.toBe(expectedDev);

    process.env.NOVU_PRODUCTION_KEY = "sk_prod_hmac_test_key";
    process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";
    const expectedProd = createHmac("sha256", "sk_prod_hmac_test_key")
      .update("user_123")
      .digest("hex");

    expect(computeSubscriberHash("user_123")).toBe(expectedProd);
    expect(expectedProd).not.toBe(expectedDev);
  });
});

describe("3. flushNotificationsAfter concurrent bundle dispatch & inline fallback", () => {
  it("flushes both bells and emails bundles concurrently and awaits inline when outside Next.js request context", async () => {
    const order: string[] = [];
    let releaseAll!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });

    mockAttemptTrigger.mockImplementation(async (row: StagedTrigger) => {
      order.push(`start:${row.id}`);
      await gate;
      if (row.id === "bell-fail") {
        throw new Error("Transient Novu 502");
      }
      order.push(`done:${row.id}`);
      return { success: true, outcome: "SENT" };
    });

    mockAttemptStaged.mockImplementation(
      async (_rows: unknown, emailType: string) => {
        order.push(`start:${emailType}`);
        await gate;
        order.push(`done:${emailType}`);
      },
    );

    const bellOk: StagedTrigger = {
      id: "bell-ok",
      workflowId: "appointment-booked",
      kind: "SINGLE",
      recipients: ["u1"],
      payload: { appointmentId: "appt-1" },
      transactionId: "appointment-booked:1",
      attempts: 0,
      status: "PENDING",
      notBeforeAt: null,
    };
    const bellFail: StagedTrigger = {
      ...bellOk,
      id: "bell-fail",
      transactionId: "appointment-booked:2",
    };

    const flushPromise = flushNotificationsAfter(
      {
        bells: [bellOk, bellFail, null],
        emails: [
          {
            rows: [
              {
                staged: {
                  id: "fe-1",
                  idempotencyKey: "APPOINTMENT_BOOKED/failed-email/fe-1",
                },
                message: {
                  from: "Familiarise <notifications@mail.familiarisenow.com>",
                  to: "u1@example.com",
                  subject: "Booked",
                  html: "<p>Booked</p>",
                },
              },
            ],
            emailType: "APPOINTMENT_BOOKED",
            budgetMs: 3_000,
          },
        ],
      },
      "test-booking-flush",
    );

    // Drain microtasks (the email sender loads lazily): all 3 dispatches must start before the gate opens
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual([
      "start:bell-ok",
      "start:bell-fail",
      "start:APPOINTMENT_BOOKED",
    ]);

    releaseAll();
    await flushPromise;

    expect(order).toContain("done:bell-ok");
    expect(order).toContain("done:APPOINTMENT_BOOKED");
    expect(mockAttemptStaged).toHaveBeenCalledWith(
      expect.any(Array),
      "APPOINTMENT_BOOKED",
      3_000,
    );
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it("attempts a bell staged twice under the same row id only once", async () => {
    mockAttemptTrigger.mockResolvedValue({ success: true, outcome: "SENT" });
    const row: StagedTrigger = {
      id: "bell-shared",
      workflowId: "appointment-booked",
      kind: "SINGLE",
      recipients: ["u1"],
      payload: { appointmentId: "appt-1" },
      transactionId: "appointment-booked:shared",
      attempts: 0,
      status: "PENDING",
      notBeforeAt: null,
    };
    const other: StagedTrigger = {
      ...row,
      id: "bell-other",
      transactionId: "appointment-booked:other",
    };

    await flushNotificationsAfter(
      { bells: [row, { ...row }, other, null, row] },
      "test-dedupe-flush",
    );

    expect(mockAttemptTrigger.mock.calls.map(([r]) => r.id)).toEqual([
      "bell-shared",
      "bell-other",
    ]);
  });
});

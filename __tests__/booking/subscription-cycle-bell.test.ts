/**
 * @vitest-environment node
 */

/**
 * The consultee's "your cycle is done" bell and required email are staged in
 * the settling transaction when the last live occurrence is decided with
 * entitlement left; the bell is keyed on the cycle, so a second pass over the
 * same state reuses its outbox row.
 */

import { expect, it, vi, type Mock } from "vitest";
const novu = vi.hoisted(() => ({ configured: true }));
vi.mock("../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => novu.configured,
  getNovuClient: () => {
    throw new Error("never sent in-tx");
  },
}));
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
const stageRenewedEmail = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => [{ id: "email-1" }]),
);
vi.mock("../../lib/email/senders/booking", () => ({
  stageSubscriptionLifecycleEmailOrAbort: (...a: unknown[]) =>
    stageRenewedEmail(...a),
}));

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { settleSubscriptionCycle } from "../../lib/booking/subscription-cycle";
import { B2C_TEMPLATES } from "../../lib/novu/templates/b2c";
import { NOVU_WORKFLOWS } from "../../lib/novu/workflows";
import { TrialAndSubscriptionEmail } from "../../emails/booking/TrialAndSubscriptionEmail";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-03-09T10:00:00.000Z");

function row(index: number, completionStatus: string) {
  const startsAt = new Date(NOW.getTime() - (5 - index) * 24 * HOUR);
  return {
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    completionStatus,
    isTentative: false,
    deletedAt: null,
  };
}

function wrapperWith(statuses: string[]) {
  return {
    organizationId: null,
    payments: [{ id: "pay-1" }],
    mentorship: {
      id: "sub-1",
      status: "APPROVED",
      sessionsTotal: 12,
      sessionsRefunded: 0,
      schedulingPeriodStartsAt: new Date("2026-03-02T00:00:00.000Z"),
      schedulingTimezone: "UTC",
      requestedBy: { userId: "consultee-user" },
      mentorshipPlan: {
        title: "Intensive",
        totalSessions: 12,
        sessionsPerWeek: 4,
        durationInMonths: 3,
        expertProfile: { user: { name: "Asha" } },
      },
    },
    occurrences: statuses.map((status, i) => row(i, status)),
  };
}

/** An outbox keyed like the real one: an upsert on transactionId is idempotent. */
function makeTx(statuses: string[]) {
  const rows = new Map<string, { id: string; transactionId: string }>();
  const upsert = vi.fn(
    ({
      where,
      create,
    }: {
      where: { transactionId: string };
      create: {
        transactionId: string;
        workflowId: string;
        payload: Record<string, unknown>;
      };
    }) => {
      const existing = rows.get(where.transactionId);
      const staged = existing ?? {
        id: `outbox-${rows.size + 1}`,
        transactionId: create.transactionId,
        workflowId: "subscription-renewed",
        kind: "SINGLE",
        recipients: ["consultee-user"],
        payload: create.payload,
        attempts: 0,
        status: "PENDING",
      };
      rows.set(where.transactionId, staged);
      return Promise.resolve(staged);
    },
  );
  return {
    tx: {
      // The plan's advisory lock, taken before the sessions are read.
      $executeRaw: vi.fn().mockResolvedValue(1),
      appointment: {
        findUnique: vi.fn().mockResolvedValue(wrapperWith(statuses)),
      },
      // #1766 (PR-Z2) — the money half runs first; the bell is what this
      // suite pins, so the stamp is a counted no-op here.
      expertEarnings: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      notificationOutbox: { upsert },
      orgMembership: { findMany: vi.fn().mockResolvedValue([]) },
      // The plan week's notice claim: won unless a test says otherwise.
      idempotencyRecord: {
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
    },
    rows,
    upsert,
  };
}

const settle = (tx: ReturnType<typeof makeTx>["tx"]) =>
  settleSubscriptionCycle(tx as never, { appointmentId: "apt-1", now: NOW });

it("stages one row when the last live occurrence completes with 8 left", async () => {
  const { tx, upsert } = makeTx([
    "COMPLETED",
    "COMPLETED",
    "COMPLETED",
    "COMPLETED",
  ]);

  const { bells } = await settle(tx);

  expect(bells).toHaveLength(1);
  const { create } = upsert.mock.calls[0][0];
  expect(create.workflowId).toBe("subscription-renewed");
  expect(create.payload).toEqual(
    expect.objectContaining({
      remainingSessions: 8,
      nextBatch: 4,
      consultantName: "Asha",
      planTitle: "Intensive",
    }),
  );
});

it.each([
  [null, { organizationId: null, scope: "personal" }],
  ["org-1", { organizationId: "org-1", scope: "org", orgName: "Acme" }],
])(
  "files the bell under the plan's tab (organisation %s)",
  async (id, scope) => {
    const { tx, upsert } = makeTx([
      "COMPLETED",
      "COMPLETED",
      "COMPLETED",
      "COMPLETED",
    ]);
    tx.appointment.findUnique.mockResolvedValue({
      ...wrapperWith(["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"]),
      organizationId: id,
      organization: id ? { name: "Acme" } : null,
    });

    await settle(tx);

    expect(upsert.mock.calls[0][0].create.payload).toEqual(
      expect.objectContaining(scope),
    );
  },
);

it("stages the subscriber's required email on the settling transaction, and no one else's", async () => {
  const { tx } = makeTx(["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"]);

  const { emails } = await settle(tx);

  expect(emails).toEqual([{ id: "email-1" }]);
  expect(stageRenewedEmail).toHaveBeenCalledTimes(1);
  expect(stageRenewedEmail).toHaveBeenCalledWith(tx, {
    subscriptionId: "sub-1",
    userIds: ["consultee-user"],
    kind: "SUBSCRIPTION_RENEWED",
    planTitle: "Intensive",
    consultantName: "Asha",
    nextBatch: 4,
    remainingSessions: 8,
    dashboardUrl: expect.any(String),
  });
});

it("stages the bell in the settling transaction alone, with no Sentry message, while Novu is not configured", async () => {
  const sentry = (await import("@sentry/nextjs")) as unknown as {
    captureMessage: Mock;
  };
  const env = process.env.NODE_ENV;
  novu.configured = false;
  Object.assign(process.env, { NODE_ENV: "production" });
  try {
    const { tx, upsert } = makeTx([
      "COMPLETED",
      "COMPLETED",
      "COMPLETED",
      "COMPLETED",
    ]);
    const { bells } = await settle(tx);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(bells).toHaveLength(1);
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  } finally {
    novu.configured = true;
    Object.assign(process.env, { NODE_ENV: env });
  }
});

it("a closing verdict whose plan week's notice another verdict already claimed stages no bell and no email, and still settles the tranches", async () => {
  const { tx, upsert } = makeTx([
    "COMPLETED",
    "COMPLETED",
    "COMPLETED",
    "COMPLETED",
  ]);
  tx.idempotencyRecord.createMany.mockResolvedValueOnce({ count: 0 });

  expect(await settle(tx)).toEqual({ bells: [], emails: [] });
  expect(tx.idempotencyRecord.createMany).toHaveBeenCalledWith({
    data: expect.objectContaining({
      scope: "subscription-cycle-notice",
      key: "sub:sub-1:cycle:1",
      userId: "consultee-user",
    }),
    skipDuplicates: true,
  });
  expect(upsert).not.toHaveBeenCalled();
  expect(stageRenewedEmail).not.toHaveBeenCalled();
  // The money half still ran before the claim.
  expect(tx.expertEarnings.findMany).toHaveBeenCalled();
});

it("stages no cycle notice while a released session waits for its new time, which the allocate page places first", async () => {
  const { tx, upsert } = makeTx(["COMPLETED", "COMPLETED", "COMPLETED"]);
  const wrapper = wrapperWith(["COMPLETED", "COMPLETED", "COMPLETED"]);
  wrapper.occurrences.push({ ...row(3, "RESCHEDULED"), isTentative: true });
  tx.appointment.findUnique.mockResolvedValue(wrapper);

  expect(await settle(tx)).toEqual({ bells: [], emails: [] });
  expect(upsert).not.toHaveBeenCalled();
  expect(stageRenewedEmail).not.toHaveBeenCalled();
});

it("a second pass (UNVERIFIED) over the same state reuses the dedupe key — no second row", async () => {
  const first = makeTx(["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"]);
  await settle(first.tx);
  const second = makeTx(["COMPLETED", "COMPLETED", "COMPLETED", "UNVERIFIED"]);
  await settle(second.tx);

  const key = (m: ReturnType<typeof makeTx>) =>
    m.upsert.mock.calls[0][0].where.transactionId;
  expect(key(second)).toBe(key(first));
});

it("stays silent while a session is still live or the plan is spent", async () => {
  const live = makeTx(["COMPLETED", "COMPLETED", "COMPLETED", "SCHEDULED"]);
  expect(await settle(live.tx)).toEqual({ bells: [], emails: [] });
  const spent = makeTx(Array(12).fill("COMPLETED"));
  expect(await settle(spent.tx)).toEqual({ bells: [], emails: [] });
  expect(live.upsert).not.toHaveBeenCalled();
  expect(spent.upsert).not.toHaveBeenCalled();
  expect(stageRenewedEmail).not.toHaveBeenCalled();
});

// A parking verdict closes the cycle while its session is still unverified, and a notice can fire
// mid-week, so neither the bell nor the email claims the sessions are done or a week is over.
it("words the cycle notice as the next batch being ready to book, with no completion or week claim", () => {
  const bell = B2C_TEMPLATES.find(
    (t) => t.workflowId === NOVU_WORKFLOWS.SUBSCRIPTION_RENEWED,
  );
  expect(bell?.inApp.body).toContain(
    "{{payload.consultantName}} can now schedule your next",
  );
  expect(bell?.inApp.body).not.toMatch(/done|complete|Week/i);

  const html = renderToStaticMarkup(
    React.createElement(TrialAndSubscriptionEmail, {
      kind: "SUBSCRIPTION_RENEWED",
      planTitle: "Intensive",
      consultantName: "Asha",
      nextBatch: 2,
      remainingSessions: 6,
      dashboardUrl: "https://example.test/dashboard",
    }),
  );
  expect(html).toContain(
    "<strong>Intensive</strong> is ready for its next sessions: Asha can now schedule your next 2 sessions (6 remaining)",
  );
  expect(html).not.toMatch(/done|complete|Week \d/i);
});

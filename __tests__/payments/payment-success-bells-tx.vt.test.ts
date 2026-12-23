/**
 * @vitest-environment node
 */

/**
 * A captured payment's bells (payment success, then "you're booked" to the
 * booker and the host) are staged on the confirmation transaction only.
 */

import { describe, expect, it, vi } from "vitest";
const mockGlobal = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("global client used");
  }),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findMany: () => mockGlobal() },
    notificationOutbox: { upsert: () => mockGlobal() },
    appointment: { findUnique: () => mockGlobal() },
    $transaction: () => mockGlobal(),
  },
}));
vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => {
    throw new Error("Novu called inside the transaction");
  },
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import type { Tx } from "@/lib/prisma";
import { deriveTransactionId } from "@/lib/novu/outbox";
import {
  loadAppointmentForEmails,
  stagePaymentSuccessBells,
  subscriptionBoughtKey,
  type PaymentWithUser,
} from "@/lib/payments/webhooks/staged-emails";

// The row shape loadAppointmentForEmails' include returns for a consultation.
const APPOINTMENT_ROW = {
  id: "appt-1",
  organizationId: null,
  organization: null,
  occurrences: [
    {
      startsAt: new Date("2026-12-01T10:00:00Z"),
      endsAt: new Date("2026-12-01T11:00:00Z"),
    },
  ],
  consultation: {
    consultationPlan: {
      title: "Intro call",
      expertProfile: { user: { id: "host-1", name: "Arjun" } },
    },
  },
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
};

const PAYMENT = {
  id: "pay-1",
  userId: "booker-1",
  amountPaise: 150_000,
  currency: "INR",
  user: { id: "booker-1", name: "Riya", learnerProfile: null },
} as unknown as PaymentWithUser;

// A subscription bought at checkout: its placeholder booking has no session yet.
const SUBSCRIPTION_ROW = {
  ...APPOINTMENT_ROW,
  occurrences: [],
  consultation: null,
  mentorship: {
    mentorshipPlan: {
      title: "Weekly coaching",
      expertProfile: { user: { id: "host-1", name: "Arjun" } },
    },
  },
};

type Upsert = {
  create: {
    workflowId: string;
    recipients: string[];
    transactionId: string;
    payload: Record<string, unknown>;
  };
};

function confirmationTx(row: unknown = APPOINTMENT_ROW) {
  const upserts: Upsert[] = [];
  const read = vi.fn(async (_args: unknown) => row);
  const tx = {
    appointment: { findUnique: read },
    user: {
      findMany: vi.fn(async () => [
        {
          id: "booker-1",
          timezone: "Asia/Kolkata",
          erasedAt: null,
          notificationPreferences: null,
        },
        {
          id: "host-1",
          timezone: "Asia/Kolkata",
          erasedAt: null,
          notificationPreferences: null,
        },
      ]),
    },
    notificationOutbox: {
      upsert: vi.fn(async (q: Upsert) => {
        upserts.push(q);
        return { id: `nx-${upserts.length}`, status: "PENDING" };
      }),
    },
    orgMembership: {},
  } as unknown as Tx;
  return { tx, upserts, read };
}

describe("stagePaymentSuccessBells", () => {
  it("stages the payment-success and booked bells through the transaction", async () => {
    const { tx, upserts } = confirmationTx();
    const appointment = await loadAppointmentForEmails(tx, "appt-1");
    if (!appointment) throw new Error("appointment not loaded");

    const staged = await stagePaymentSuccessBells(
      tx,
      PAYMENT,
      appointment,
      "CONSULTATION",
    );

    expect(mockGlobal).not.toHaveBeenCalled();
    expect(
      upserts.map((q) => [q.create.workflowId, q.create.recipients]),
    ).toEqual([
      ["payment-success", ["booker-1"]],
      ["appointment-booked", ["booker-1", "host-1"]],
    ]);
    // A booker and host in one time zone share a MULTI row, attempted once.
    expect(staged.map((row) => row.id)).toEqual(["nx-1", "nx-2"]);
  });

  it("names a paid trial by its plan's title", async () => {
    const { tx, upserts } = confirmationTx({
      ...APPOINTMENT_ROW,
      consultation: null,
      trial: {
        id: "trial-1",
        mentorshipPlan: {
          title: "Career mentorship",
          expertProfile: { user: { id: "host-1", name: "Arjun" } },
        },
      },
    });
    const appointment = await loadAppointmentForEmails(tx, "appt-1");
    if (!appointment) throw new Error("appointment not loaded");

    await stagePaymentSuccessBells(tx, PAYMENT, appointment, "TRIAL");

    expect(
      upserts.map((q) => [q.create.workflowId, q.create.payload.planTitle]),
    ).toEqual([
      ["payment-success", "Career mentorship"],
      ["appointment-booked", "Career mentorship"],
    ]);
  });

  it("reads the booking in one joined statement", async () => {
    const { tx, read } = confirmationTx();
    await loadAppointmentForEmails(tx, "appt-1");
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ relationLoadStrategy: "join" }),
    );
  });

  it("tells only the expert of a captured subscription, under the key the checkout rails use", async () => {
    const { tx, upserts } = confirmationTx(SUBSCRIPTION_ROW);
    const appointment = await loadAppointmentForEmails(tx, "appt-1");
    if (!appointment) throw new Error("appointment not loaded");

    await stagePaymentSuccessBells(tx, PAYMENT, appointment, "MENTORSHIP");

    const booked = upserts.filter(
      (q) => q.create.workflowId === "appointment-booked",
    );
    expect(booked).toHaveLength(1);
    expect(booked[0].create.recipients).toEqual(["host-1"]);
    expect(booked[0].create.payload).toMatchObject({
      subscribed: true,
      consulteeName: "Riya",
      planTitle: "Weekly coaching",
    });
    // One key per payment: the commit that confirms a no-gateway rail stages this same row.
    expect(booked[0].create.transactionId).toBe(
      deriveTransactionId(
        "appointment-booked",
        ["host-1"],
        {},
        subscriptionBoughtKey("pay-1"),
      ),
    );
  });
});

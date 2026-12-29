/**
 * @vitest-environment node
 */

/**
 * A booking that checkout confirms itself has no capture, so its booked notice is staged on the
 * checkout commit's own transaction: an event seat keyed by the join that commit wrote, a
 * consultation keyed by its payment. The notice commits or rolls back with the booking.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockBooked = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => [
    { success: true, staged: { id: "bell-1" } },
  ]),
);
const mockPaymentSuccess = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu", () => ({
  notifyAppointmentBooked: (...args: unknown[]) => mockBooked(...args),
  notifyPaymentSuccess: (...args: unknown[]) => mockPaymentSuccess(...args),
}));
const mockStageEmails = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => [{ id: "mail-1" }]),
);
const mockEvents: string[] = vi.hoisted(() => []);
const PREPARED = vi.hoisted(() => ({
  key: "booked-args",
  prepared: { rows: [] },
}));
const mockPrepareEmails = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => {
    mockEvents.push("render");
    return PREPARED;
  }),
);
vi.mock("../../lib/email/senders/booking", () => ({
  stageAppointmentBookedEmail: (...args: unknown[]) => mockStageEmails(...args),
  prepareAppointmentBookedEmail: (...args: unknown[]) =>
    mockPrepareEmails(...args),
}));
const mockGlobalAppointmentRead = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<unknown> => mockAppointment),
);
// Reads before the commit go through the global client; nothing opens a transaction of its own.
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: () => {
      throw new Error("the notice opened its own transaction");
    },
    webinar: {
      findUnique: async () => ({ appointment: { id: "appt-1" } }),
    },
    user: { findUnique: async () => ({ name: "Riya" }) },
    appointment: {
      findUnique: (args: unknown) => mockGlobalAppointmentRead(args),
    },
  },
}));

import type { Tx } from "@/lib/prisma";
import {
  prepareSeatNotice,
  seatRegisteredKey,
  stageOneToOneNoticeTx,
  stageSeatNoticeTx,
} from "@/lib/payments/checkout/booked-notice";

const mockAppointment = vi.hoisted(() => ({
  id: "appt-1",
  organizationId: null,
  organization: null,
  occurrences: [
    {
      startsAt: new Date("2026-11-20T10:00:00Z"),
      endsAt: new Date("2026-11-20T11:00:00Z"),
    },
  ],
  consultation: null,
  mentorship: null,
  trial: null,
  class: null,
  webinar: {
    webinarPlan: {
      title: "Intro to Python",
      collaborators: [],
      expertProfile: { user: { id: "host-1", name: "Arjun" } },
    },
  },
}));
const mockConsultation = {
  ...mockAppointment,
  id: "appt-c",
  webinar: null,
  consultation: {
    consultationPlan: {
      title: "Career call",
      expertProfile: { user: { id: "host-1", name: "Arjun" } },
    },
  },
};
const commitTx = {
  user: { findUnique: async () => ({ name: "Riya" }) },
  appointment: { findUnique: async () => mockAppointment },
} as unknown as Tx;

const stage = (joinId = "hist-join-1") =>
  stageSeatNoticeTx(commitTx, {
    appointmentId: "appt-1",
    userId: "u-1",
    appointmentType: "WEBINAR",
    join: { participantId: "part-1", joinId },
    prepared: null,
    paidBy: null,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockEvents.length = 0;
});

it("with no preparation, stages the buyer's booked bell and email on the commit's transaction, under the join's key", async () => {
  await expect(stage()).resolves.toEqual({
    bells: [{ id: "bell-1" }],
    emails: [{ rows: [{ id: "mail-1" }], emailType: "APPOINTMENT_BOOKED" }],
  });
  expect(mockBooked).toHaveBeenCalledWith(
    ["u-1"],
    expect.objectContaining({ appointmentId: "appt-1", learnerName: "Riya" }),
    "seat-registered:part-1:hist-join-1",
    expect.objectContaining({ tx: commitTx }),
  );
  // The host side hears of seats once a day, not per seat.
  expect(mockStageEmails.mock.calls[0][1]).toMatchObject({
    expertUserId: null,
  });
  // Nothing was prepared, so the commit reads and renders it itself.
  expect(mockStageEmails).toHaveBeenCalledWith(
    commitTx,
    expect.anything(),
    null,
  );
});

it("names the next session to a learner who joins after the first ones ran, in the bell and the email", async () => {
  const hour = 3_600_000;
  const at = (hours: number) => ({
    startsAt: new Date(Date.now() + hours * hour),
    endsAt: new Date(Date.now() + (hours + 1) * hour),
  });
  const next = at(48);
  const joinedTx = {
    ...commitTx,
    appointment: {
      findUnique: async () => ({
        ...mockAppointment,
        occurrences: [at(-168), next, at(216)],
      }),
    },
  } as unknown as Tx;

  await stageSeatNoticeTx(joinedTx, {
    appointmentId: "appt-1",
    userId: "u-1",
    appointmentType: "WEBINAR",
    join: { participantId: "part-1", joinId: "hist-late" },
    prepared: null,
    paidBy: null,
  });

  expect(mockBooked.mock.calls[0][1]).toMatchObject({
    dateTime: next.startsAt.toISOString(),
  });
  expect(mockStageEmails.mock.calls[0][1]).toMatchObject({
    startsAt: next.startsAt,
  });
});

it("gives a rejoin of the same seat a key of its own", () => {
  expect(seatRegisteredKey("part-1", "hist-rejoin")).not.toBe(
    seatRegisteredKey("part-1", "hist-join-1"),
  );
});

it("renders the email before the commit opens, from one joined read, so the commit only inserts the rows", async () => {
  const prepared = await prepareSeatNotice({
    appointmentType: "WEBINAR",
    eventId: "web-1",
    userId: "u-1",
    paidBy: null,
  });
  expect(mockEvents).toEqual(["render"]);
  expect(mockGlobalAppointmentRead).toHaveBeenCalledWith(
    expect.objectContaining({ relationLoadStrategy: "join" }),
  );
  // The commit's transaction has nothing to read: the notice was prepared from data read before it.
  const insertOnlyTx = {} as unknown as Tx;
  await stageSeatNoticeTx(insertOnlyTx, {
    appointmentId: "appt-1",
    userId: "u-1",
    appointmentType: "WEBINAR",
    join: { participantId: "part-1", joinId: "hist-join-1" },
    prepared,
    paidBy: null,
  });
  expect(mockEvents).toEqual(["render"]);
  expect(mockStageEmails).toHaveBeenCalledWith(
    insertOnlyTx,
    expect.anything(),
    PREPARED,
  );
  expect(mockBooked).toHaveBeenCalledWith(
    ["u-1"],
    expect.anything(),
    "seat-registered:part-1:hist-join-1",
    expect.objectContaining({ tx: insertOnlyTx }),
  );
});

describe("a consultation confirmed at checkout", () => {
  const consultationRead = vi.fn(
    async (_args: unknown): Promise<unknown> => mockConsultation,
  );
  // Only the booking is read in the commit: the buyer's name came from before it.
  const consultationTx = {
    appointment: { findUnique: (args: unknown) => consultationRead(args) },
  } as unknown as Tx;
  const stageConsultation = (paidBy: string | null = null) =>
    stageOneToOneNoticeTx(consultationTx, {
      appointmentId: "appt-c",
      appointmentType: "CONSULTATION",
      userId: "u-1",
      buyerName: "Riya",
      paymentId: "pay-1",
      paidBy,
    });

  it("stages the booked bell and emails, keyed on its payment, from one joined read and no receipt", async () => {
    await expect(stageConsultation()).resolves.toEqual({
      bells: [{ id: "bell-1" }],
      emails: [{ rows: [{ id: "mail-1" }], emailType: "APPOINTMENT_BOOKED" }],
    });
    expect(consultationRead).toHaveBeenCalledWith({
      where: { id: "appt-c" },
      include: expect.any(Object),
      relationLoadStrategy: "join",
    });
    // Its appointment exists only after the commit's write, so its email renders here.
    expect(mockStageEmails).toHaveBeenCalledWith(
      consultationTx,
      expect.objectContaining({
        appointmentId: "appt-c",
        learnerName: "Riya",
        expertUserId: "host-1",
      }),
      undefined,
    );
    expect(mockBooked).toHaveBeenCalledWith(
      ["u-1", "host-1"],
      expect.objectContaining({
        appointmentId: "appt-c",
        appointmentType: "CONSULTATION",
        learnerName: "Riya",
      }),
      "checkout-booked:pay-1",
      expect.objectContaining({ tx: consultationTx }),
    );
    expect(mockPaymentSuccess).not.toHaveBeenCalled();
  });

  it("stages nothing when the booking cannot be read", async () => {
    consultationRead.mockResolvedValueOnce(null);
    await expect(stageConsultation()).resolves.toEqual({});
    expect(mockStageEmails).not.toHaveBeenCalled();
    expect(mockBooked).not.toHaveBeenCalled();
  });

  it("names the paying organisation to the learner alone, and links every party to the booking", async () => {
    consultationRead.mockResolvedValueOnce({
      ...mockConsultation,
      organizationId: "org-1",
      organization: { name: "Acme Corp" },
    });
    await stageConsultation("Acme Corp");
    expect(mockBooked).toHaveBeenCalledTimes(2);
    expect(mockBooked).toHaveBeenCalledWith(
      ["u-1"],
      expect.objectContaining({ paidBy: "Acme Corp" }),
      "checkout-booked:pay-1",
      expect.anything(),
    );
    expect(mockBooked).toHaveBeenCalledWith(
      ["host-1"],
      expect.not.objectContaining({ paidBy: expect.anything() }),
      "checkout-booked:pay-1",
      expect.anything(),
    );
    expect(mockStageEmails).toHaveBeenCalledWith(
      consultationTx,
      expect.objectContaining({
        paidBy: "Acme Corp",
        dashboardUrl: expect.stringMatching(
          /\/dashboard\/go\/auto\/appointments\/appt-c$/,
        ),
      }),
      undefined,
    );
  });
});

describe("a mentorship confirmed at checkout", () => {
  // The placeholder booking a mentorship is bought on has no session yet.
  const mentorshipTx = {
    appointment: {
      findUnique: async () => ({
        ...mockAppointment,
        id: "appt-s",
        occurrences: [],
        webinar: null,
        mentorship: {
          mentorshipPlan: {
            title: "Weekly coaching",
            expertProfile: { user: { id: "host-1", name: "Arjun" } },
          },
        },
      }),
    },
  } as unknown as Tx;

  it("tells only the expert, keyed on the payment", async () => {
    await expect(
      stageOneToOneNoticeTx(mentorshipTx, {
        appointmentId: "appt-s",
        appointmentType: "MENTORSHIP",
        userId: "u-1",
        buyerName: "Riya",
        paymentId: "pay-1",
        paidBy: "Acme Corp",
      }),
    ).resolves.toEqual({
      bells: [{ id: "bell-1" }],
      emails: [{ rows: [{ id: "mail-1" }], emailType: "APPOINTMENT_BOOKED" }],
    });
    expect(mockBooked).toHaveBeenCalledTimes(1);
    expect(mockBooked).toHaveBeenCalledWith(
      ["host-1"],
      expect.objectContaining({
        appointmentId: "appt-s",
        subscribed: true,
        learnerName: "Riya",
        planTitle: "Weekly coaching",
      }),
      "mentorship-bought:pay-1",
      expect.objectContaining({ tx: mentorshipTx }),
    );
    expect(mockStageEmails).toHaveBeenCalledWith(
      mentorshipTx,
      expect.objectContaining({ subscribed: true, startsAt: null }),
      undefined,
    );
  });
});

/**
 * @vitest-environment node
 */

// Calendar links in the booking emails: the booked one names the next session ahead, not a past one, and a moved or
// cancelled one links the learner's own file.

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/email/preferences", () => ({
  EMAIL_PREFERENCE_SELECT: undefined,
  loadEmailRecipients: vi.fn(async () => [
    {
      userId: "buyer",
      category: "APPOINTMENTS",
      email: "buyer@example.com",
      name: "Priya",
      zone: "Asia/Kolkata",
      allowed: true,
      unsubscribeUrl: null,
    },
  ]),
}));
const renderEmail = vi.hoisted(() =>
  vi.fn(async function (_element: unknown) {
    return {
      html: "<p>hi</p>",
      text: "hi",
    };
  }),
);
vi.mock("../../lib/email/render", () => ({
  renderEmail: (element: unknown) => renderEmail(element),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import { stamp } from "../../lib/appointments/ics";
import { loadEmailRecipients } from "../../lib/email/preferences";
import {
  prepareAppointmentCancelledEmail,
  sendAppointmentRescheduledEmail,
} from "../../lib/email/senders/booking";
import {
  prepareBookedEmails,
  type AppointmentForEmails,
} from "../../lib/payments/webhooks/staged-emails";

const DAY = 24 * 3600_000;
const past = new Date(Date.now() - 2 * DAY);
const next = new Date(Date.now() + 2 * DAY);

it("links the next upcoming session when the first live one is already past", async () => {
  const appointment = {
    id: "appt-class",
    organizationId: null,
    occurrences: [
      { startsAt: past, endsAt: new Date(past.getTime() + 3600_000) },
      { startsAt: next, endsAt: new Date(next.getTime() + 3600_000) },
    ],
    class: {
      classPlan: {
        title: "Deep work",
        expertProfile: { user: { id: "host", name: "Hannah" } },
        collaborators: [],
      },
    },
  } as unknown as AppointmentForEmails;
  const payment = {
    userId: "buyer",
    user: { name: "Priya" },
  } as unknown as Parameters<typeof prepareBookedEmails>[0];

  await prepareBookedEmails(payment, appointment, "CLASS");

  const element = renderEmail.mock.calls[0][0] as {
    props: { calendar?: { googleUrl: string } | null };
  };
  const dates = new URL(element.props.calendar!.googleUrl).searchParams.get(
    "dates",
  );
  expect(dates?.startsWith(stamp(next))).toBe(true);
});

it("names a paid trial by its plan's title", async () => {
  const appointment = {
    id: "appt-trial",
    organizationId: null,
    occurrences: [
      { startsAt: next, endsAt: new Date(next.getTime() + 1800_000) },
    ],
    trial: {
      id: "trial-1",
      mentorshipPlan: {
        title: "Career mentorship",
        expertProfile: { user: { id: "host", name: "Hannah" } },
      },
    },
  } as unknown as AppointmentForEmails;
  const payment = {
    userId: "buyer",
    user: { name: "Priya" },
  } as unknown as Parameters<typeof prepareBookedEmails>[0];
  renderEmail.mockClear();

  await prepareBookedEmails(payment, appointment, "TRIAL");

  expect(renderEmail.mock.calls[0][0]).toMatchObject({
    props: { planTitle: "Career mentorship", appointmentType: "trial" },
  });
});

/** The calendar file each recipient's copy links, by user. */
async function filesSent(send: () => Promise<unknown>) {
  const [buyer] = await loadEmailRecipients([], null);
  vi.mocked(loadEmailRecipients).mockResolvedValueOnce([
    buyer,
    { ...buyer, userId: "host", email: "host@example.com", name: "Hannah" },
  ]);
  renderEmail.mockClear();
  await send();
  return renderEmail.mock.calls.map(([element]) => {
    const { props } = element as {
      props: { recipientName: string; calendarUrl?: string | null };
    };
    return [props.recipientName, props.calendarUrl ?? null];
  });
}

const both = {
  appointmentId: "appt-1",
  userIds: ["buyer", "host"],
  attendeeUserIds: ["buyer"],
  dashboardUrl: "/dashboard",
};
const ownFile = expect.stringMatching(/\/api\/calendar\/appt-1\?u=buyer&t=/);

it.each([
  ["a cancelled session", { onCalendar: true as const }, ownFile],
  ["a request that was never on a calendar", {}, null],
])(
  "%s links the learner's file only when there is one",
  async (_l, over, file) => {
    const sent = await filesSent(() =>
      prepareAppointmentCancelledEmail({
        ...both,
        cancelledBy: "Hannah",
        ...over,
      }),
    );
    expect(sent).toEqual([
      ["Priya", file],
      ["Hannah", null],
    ]);
  },
);

it.each([
  ["MOVED" as const, ownFile],
  ["PROPOSED" as const, null],
])(
  "%s links the learner's file only once the session moved",
  async (outcome, file) => {
    const sent = await filesSent(() =>
      sendAppointmentRescheduledEmail(
        {
          ...both,
          outcome,
          appointmentType: "CONSULTATION",
          newStartsAt: next,
        },
        1_000,
      ),
    );
    expect(sent).toEqual([
      ["Priya", file],
      ["Hannah", null],
    ]);
  },
);

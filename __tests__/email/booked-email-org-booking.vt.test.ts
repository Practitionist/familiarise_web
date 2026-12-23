/**
 * @vitest-environment node
 */

// The booked email of an organisation's booking opens the booking for every party, names the
// paying organisation to the learner alone, and a subscription bought before any session tells only its expert.

import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
const mockRecipients = vi.hoisted(() =>
  vi.fn(async (userIds: string[]) =>
    userIds.map((userId) => ({
      userId,
      category: "APPOINTMENTS",
      email: `${userId}@example.com`,
      name: userId,
      zone: "Asia/Kolkata",
      allowed: true,
      unsubscribeUrl: null,
    })),
  ),
);
vi.mock("../../lib/email/preferences", () => ({
  EMAIL_PREFERENCE_SELECT: undefined,
  loadEmailRecipients: (userIds: string[]) => mockRecipients(userIds),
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
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import {
  prepareBookedEmails,
  type AppointmentForEmails,
} from "../../lib/payments/webhooks/staged-emails";

type Props = {
  role: string;
  dashboardUrl: string;
  paidBy?: string;
  subscribed?: boolean;
};
const rendered = () =>
  renderEmail.mock.calls.map(
    ([element]) => (element as { props: Props }).props,
  );

const start = new Date(Date.now() + 2 * 24 * 3600_000);
const plan = (title: string) => ({
  title,
  expertProfile: { user: { id: "host", name: "Hannah" } },
});
// The row shape APPOINTMENT_FOR_EMAILS_INCLUDE returns.
const orgConsultation = {
  id: "appt-org",
  organizationId: "org-1",
  organization: { name: "Acme Corp" },
  occurrences: [
    { startsAt: start, endsAt: new Date(start.getTime() + 3600_000) },
  ],
  consultation: { consultationPlan: plan("Career call") },
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
} as unknown as AppointmentForEmails;

beforeEach(() => vi.clearAllMocks());

it("links the host of an organisation's booking to the booking, and tells only the learner who paid", async () => {
  await prepareBookedEmails(
    { userId: "buyer", user: { name: "Priya" }, paidBy: "Acme Corp" },
    orgConsultation,
    "CONSULTATION",
  );

  const byRole = Object.fromEntries(rendered().map((p) => [p.role, p]));
  for (const props of Object.values(byRole)) {
    expect(props.dashboardUrl).toMatch(
      /\/dashboard\/go\/auto\/appointments\/appt-org$/,
    );
  }
  expect(byRole.consultee.paidBy).toBe("Acme Corp");
  expect(byRole.consultant.paidBy).toBeUndefined();
});

it("tells only the expert when a subscription is bought before any session", async () => {
  const subscription = {
    ...orgConsultation,
    id: "appt-sub",
    occurrences: [],
    consultation: null,
    mentorship: { mentorshipPlan: plan("Weekly coaching") },
  } as unknown as AppointmentForEmails;

  await prepareBookedEmails(
    { userId: "buyer", user: { name: "Priya" } },
    subscription,
    "MENTORSHIP",
  );

  expect(mockRecipients).toHaveBeenCalledWith(["host"]);
  expect(rendered()).toEqual([
    expect.objectContaining({ role: "consultant", subscribed: true }),
  ]);
});

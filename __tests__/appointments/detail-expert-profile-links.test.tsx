/**
 * A learner's booking page links to the expert's public profile ("Book
 * again", "Continue with <expert>", the trial's next step) only when that page
 * is served; the detail read says so without shipping the verification status.
 */

import { expect, it, vi } from "vitest";
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findUnique: (...a: unknown[]) => findUnique(...a) },
  },
}));
// "Book again" is the RequestAgainButton, which needs the app router.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../lib/appointments/report-anomalies", () => ({
  bookingAnomalies: () => [],
  scheduleAnomalyReport: () => undefined,
}));

import * as React from "react";
import { render } from "@testing-library/react";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import {
  LearnerExtraActions,
  TrialContinueCard,
} from "@/app/dashboard/learner/[learnerId]/(features)/appointments/[appointmentId]/DetailPageClient";

const DAY = 86_400_000;
const user = (id: string, name: string) => ({
  id,
  name,
  image: null,
  timezone: "Asia/Kolkata",
});
const expert = (verificationStatus: string, deletedAt: Date | null) => ({
  id: "cp_michael",
  userId: "u_michael",
  user: user("u_michael", "Michael Anderson"),
  verificationStatus,
  deletedAt,
});
const heldOccurrence = {
  id: "occ_1",
  appointmentId: "appt_1",
  startsAt: new Date(Date.now() - 3 * DAY),
  endsAt: new Date(Date.now() - 3 * DAY + 3_600_000),
  isTentative: false,
  completionStatus: "COMPLETED",
  deletedAt: null,
  meeting: null,
};
const base = {
  id: "appt_1",
  deletedAt: null,
  organizationId: null,
  organization: null,
  webinarId: null,
  classId: null,
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
  payments: [],
  rescheduleRequests: [],
  occurrences: [heldOccurrence],
  statusHistory: [],
  participants: [],
  _count: { occurrences: 0 },
};
const consultationRow = (profile: ReturnType<typeof expert>) => ({
  ...base,
  appointmentType: "CONSULTATION",
  consultation: {
    id: "c_1",
    status: "COMPLETED",
    pendingPaymentUrl: null,
    consultationPlan: {
      title: "Career consultation",
      expertProfile: profile,
    },
    requestedBy: {
      id: "ce_daniel",
      userId: "u_daniel",
      user: { ...user("u_daniel", "Daniel Brown"), email: "d@test" },
    },
  },
});
const trialRow = (profile: ReturnType<typeof expert>) => ({
  ...base,
  appointmentType: "TRIAL",
  trial: {
    id: "t_1",
    status: "COMPLETED",
    learnerProfile: {
      id: "ce_daniel",
      userId: "u_daniel",
      user: user("u_daniel", "Daniel Brown"),
    },
    expertProfile: profile,
    mentorshipPlan: { title: "Trial", expertProfile: profile },
  },
});

async function vmFor(row: unknown) {
  findUnique.mockResolvedValue(row);
  const detail = await readAppointmentDetail("appt_1");
  if (!detail) throw new Error("no detail");
  return { detail, vm: mapAppointmentDetail(detail, "learner").vm };
}

const profileLinks = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('a[href^="/explore/experts/"]')).map(
    (a) => a.textContent,
  );

it.each([
  ["VERIFIED", null, ["Book again"]],
  ["PENDING_VERIFICATION", null, []],
  ["VERIFIED", new Date("2026-11-19T00:00:00.000Z"), []],
])(
  "a %s expert (deleted %s) gets the profile links %j",
  async (status, deletedAt, links) => {
    const { detail, vm } = await vmFor(
      consultationRow(expert(status, deletedAt)),
    );
    expect(JSON.stringify(detail)).not.toMatch(
      /verificationStatus|PENDING_VERIFICATION/,
    );
    const { container } = render(
      <LearnerExtraActions
        vm={vm}
        learnerId="ce_daniel"
        appointmentId="appt_1"
        hasOverflowMessageAction
        openChat={vi.fn()}
      />,
    );
    expect(profileLinks(container)).toEqual(links);
  },
);

it.each([
  ["VERIFIED", null, { headline: "Product lead", rating: 4.8 }],
  ["PENDING_VERIFICATION", null, null],
  ["VERIFIED", new Date("2026-11-19T00:00:00.000Z"), null],
])(
  "a %s expert (deleted %s) ships the headline and rating %j",
  async (status, deletedAt, expected) => {
    const { detail } = await vmFor(
      consultationRow({
        ...expert(status, deletedAt),
        headline: "Product lead",
        publishedRating: 4.8,
      } as ReturnType<typeof expert>),
    );
    expect(detail.expertFacts).toEqual(expected);
    expect(
      JSON.stringify(detail.appointment.consultation?.consultationPlan),
    ).not.toMatch(/headline|publishedRating/);
  },
);

it.each([
  ["VERIFIED", 1],
  ["PENDING_VERIFICATION", 0],
])(
  "a completed trial with a %s expert offers %i profile link",
  async (status, n) => {
    const { vm } = await vmFor(trialRow(expert(status, null)));
    const { container } = render(<TrialContinueCard vm={vm} />);
    expect(profileLinks(container)).toHaveLength(n);
  },
);

it("carries the refund a cancelled booking's own payment received, for the Resources card", async () => {
  const row = consultationRow(expert("VERIFIED", null));
  const { vm } = await vmFor({
    ...row,
    consultation: { ...row.consultation, status: "CANCELLED" },
    payments: [
      {
        id: "pay_1",
        userId: "u_daniel",
        paymentIntent: "order_1",
        amountPaise: 50_000,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        expiresAt: null,
        refunds: [
          {
            amountPaise: 50_000,
            status: "SUCCEEDED",
            updatedAt: new Date("2026-11-19T00:00:00.000Z"),
          },
        ],
      },
    ],
  });
  expect(vm.refunded?.paise).toBe(50_000);
});

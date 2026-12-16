/**
 * @jest-environment node
 */

/** The expert's inbox row carries the same engagement tag the public card shows, read from the inbox's own select. */
jest.mock("server-only", () => ({}));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/data/consultant-detail", () => ({
  getConsultantReviewTracks: jest.fn(),
}));

import { toOwnReviewRow } from "@/lib/reviews-inbox";
import { engagementPayment } from "../fixtures/review-engagement";

type Record = Parameters<typeof toOwnReviewRow>[0];

type Appointment = NonNullable<Record["appointment"]>;

const paid: Appointment["payments"][number] = {
  organizationId: null,
  ...engagementPayment("appt-1", BigInt(50_000)),
};

const booking = (payments: Appointment["payments"]): Appointment => ({
  organizationId: null,
  payments,
  consultation: { consultationPlan: { title: "Career call" } },
  mentorship: null,
  webinar: null,
  class: null,
});

const row: Record = {
  id: "rv-1",
  rating: 2,
  reviewDescription: "Fine",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  editedAt: null,
  revisionNo: 1,
  isAnonymous: false,
  track: "ONE_TO_ONE",
  appointmentId: "appt-1",
  replyBody: null,
  repliedAt: null,
  replyDeletedAt: null,
  replyRemovedBy: null,
  learnerProfile: { user: { name: "Asha", image: null, payments: [] } },
  appointment: booking([
    {
      ...paid,
      refunds: [{ amountPaise: BigInt(50_000), status: "SUCCEEDED" }],
    },
  ]),
};

describe("toOwnReviewRow", () => {
  it("tags a fully refunded engagement and a free one, and leaves a paid one untagged", () => {
    expect(toOwnReviewRow(row).engagement).toBe("REFUNDED");
    expect(
      toOwnReviewRow({ ...row, appointment: booking([]) }).engagement,
    ).toBe("FREE");
    expect(
      toOwnReviewRow({ ...row, appointment: booking([paid]) }).engagement,
    ).toBeNull();
  });

  it("carries no tag on an anonymous review, whose tag would name its author to the expert", () => {
    expect(toOwnReviewRow({ ...row, isAnonymous: true }).engagement).toBeNull();
  });
});

/**
 * Session and charge times are printed in the viewer's zone and name it; a
 * public review's day is one day for the server and every browser.
 */
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

import { PaymentDetailClient } from "@/app/dashboard/learner/[learnerId]/(features)/payments/[paymentId]/PaymentDetailClient";
import { OrgActorDetail } from "@/app/dashboard/organization/[orgId]/appointments/[appointmentId]/OrgActorDetail";
import Review from "@/app/explore/experts/[expertId]/components/Review";
import type { LearnerPaymentDetail } from "@/lib/data/learner-payment-detail";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => {},
}));
vi.mock(
  "@/app/dashboard/organization/[orgId]/appointments/AllocateOrgBookingDialog",
  () => ({ AllocateOrgBookingDialog: () => null }),
);

afterEach(cleanup);

const inZone = (zone: string, node: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DisplayZoneProvider zone={zone}>{node}</DisplayZoneProvider>
    </QueryClientProvider>,
  );

it("the organisation's booking page names the viewer's zone and a voided session", () => {
  inZone(
    "America/Punta_Arenas",
    <OrgActorDetail
      orgId="org-1"
      orgName="Acme"
      appointmentId="apt-1"
      meta={{
        title: "Career chat",
        kind: "CONSULTATION",
        status: "APPROVED",
        expertName: "Expert",
        learnerName: "Learner",
        learnerUserId: "u-1",
        expertProfileId: "cp-1",
        sessionMinutes: 60,
        sessions: [
          {
            id: "o1",
            startsAt: new Date("2026-12-23T02:00:00.000Z"),
            endsAt: null,
            voidedAs: "Lost to a platform outage",
          },
        ],
      }}
      canCancel={false}
      reschedule={null}
      isMentorship={false}
    />,
  );
  expect(
    screen.getByText(
      /^22 Dec 2026, 11:00 pm GMT-3 \(Lost to a platform outage\)$/,
    ),
  ).toBeTruthy();
});

const learnerPayment = (testPayment: boolean) =>
  ({
    row: {
      id: "pay-1",
      status: "SUCCEEDED",
      amountPaise: 50_000,
      taxAmountPaise: 0,
      refundedPaise: 0,
      currency: "INR",
      planTitle: "Career chat",
      expertName: "Expert",
      appointmentId: null,
      fundingBreakdown: [],
      discount: null,
      discountBreakdown: { codeDiscountPaise: 0, welcomeDiscountPaise: 0 },
      createdAt: "2026-12-23T06:00:00.000Z",
    },
    moneyState: { state: "PAID", label: "Paid", tone: "success", line: "Paid" },
    showAmount: true,
    payer: "Paid by you",
    refundTimeline: [],
    refunds: [],
    taxDocumentsAvailable: true,
    gstUnregistered: false,
    testPayment,
    receiptHref: null,
    invoicePdfHref: null,
    creditNotes: [],
    coPays: [],
    creditHeldPaise: 0,
    gatewayOrderMinted: true,
  }) as unknown as LearnerPaymentDetail;

it.each([
  ["a test payment says so and promises no tax invoice", true],
  ["a real payment says when its tax invoice comes", false],
])(
  "the learner's payment page prints the charge date in their zone; %s",
  (_, testPayment) => {
    inZone(
      "America/Phoenix",
      <PaymentDetailClient
        learnerId="ce-1"
        detail={learnerPayment(testPayment)}
      />,
    );
    expect(screen.getByText("22 Dec 2026, 11:00 pm MST")).toBeTruthy();
    expect(!!screen.queryByText(/^Test payment, not a tax invoice/)).toBe(
      testPayment,
    );
    expect(!!screen.queryByText(/A tax invoice is issued once/)).toBe(
      !testPayment,
    );
  },
);

it("a public review prints the same day whatever the runtime's zone is", () => {
  const zone = process.env.TZ;
  process.env.TZ = "UTC";
  try {
    const review = {
      id: "r-1",
      createdAt: "2026-12-09T22:48:54.000Z",
      rating: 5,
      reviewDescription: "Clear and useful.",
      learnerProfile: null,
      expertProfile: null,
    } as unknown as React.ComponentProps<typeof Review>;
    render(<Review {...review} />);
    expect(screen.getByText("10/12/2026")).toBeTruthy();
  } finally {
    process.env.TZ = zone;
  }
});

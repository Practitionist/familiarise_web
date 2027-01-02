/**
 * What a screen that shows payments sends, as the log's own parser reads it: the same open for every refetch, a new one
 * each time it is opened, and the case it was opened for. And the administrator's list of those opens.
 */
import { expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import {
  reads,
  readsEachOpen,
  refresh,
  renderConsole,
  row,
  serve,
  expectLinksToKeepCase,
} from "./console-page";

import { PaymentViewsTab } from "@/components/dashboard/backoffice/money/PaymentViewsTab";
import { TraceTimeline } from "@/components/dashboard/backoffice/trace/TraceTimeline";
import { EntityTraceView } from "@/components/dashboard/backoffice/EntityTraceView";
import { RefundDoorDialog } from "@/components/dashboard/backoffice/money/RefundDoorDialog";
import { PaymentsList } from "@/components/dashboard/backoffice/payments/PaymentsList";
import { EarningsTab } from "@/components/dashboard/backoffice/payouts/EarningsTab";
import { PayoutsList } from "@/components/dashboard/backoffice/payouts/PayoutsList";
import { useCaseData } from "@/components/dashboard/backoffice/support/CaseConversation";
import { ExpertTab } from "@/components/dashboard/backoffice/users/ExpertTab";
import { PaymentsPanel } from "@/components/dashboard/backoffice/users/PersonRecords";
import { PaymentDetailPage } from "@/components/dashboard/shared/PaymentDetailPage";
import { paymentViewOf } from "@/lib/backoffice/payment-views";

const USER = "0199a1b2-0000-7000-8000-0000000000aa";
const CASE = "0199a1b2-0000-7000-8000-0000000000cc";
const SECTION = `/api/admin/users/${USER}/sections/payments`;
const PAYMENT = {
  id: "0199a1b2-0000-7000-8000-0000000000bb",
  amountPaise: 118_000,
  currency: "INR",
  paymentStatus: "SUCCEEDED",
  paymentGateway: "RAZORPAY",
  paymentMethod: "CARD",
  createdAt: "2026-12-09T04:00:00.000Z",
};
const opens = () =>
  vi
    .mocked(fetch)
    .mock.calls.map(([, init]) => paymentViewOf(new Headers(init?.headers)));

it("a refetch is the same open, a second visit is a new one, and the case goes with it", async () => {
  serve({ [SECTION]: { rows: [PAYMENT] } });
  const panel = (
    <PaymentsPanel userId={USER} person={{ name: "Riya", email: "r@x.test" }} />
  );
  const path = `/users/${USER}?case=${CASE}`;
  const first = renderConsole(panel, { path });
  const link = await screen.findByRole("link", { name: /1,180/ });
  expect(link).toHaveAttribute(
    "href",
    expect.stringContaining(`/payments/${PAYMENT.id}?case=${CASE}`),
  );
  // Coming back to the browser tab reads again by itself.
  act(() => void window.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(reads(SECTION)).toHaveLength(2));
  first.unmount();
  renderConsole(panel, { path });
  await waitFor(() => expect(reads(SECTION)).toHaveLength(3));
  const [a, again, b] = opens();
  expect(again).toEqual(a);
  expect(a.caseId).toBe(CASE);
  expect(b.viewId).not.toBe(a.viewId);
});

const DETAIL = {
  ...PAYMENT,
  originalAmountPaise: 118_000,
  taxAmountPaise: 0,
  legs: [],
  paymentIntent: "order_Q1w2e3r4t5y6u7",
  user: { id: USER, name: "Riya", email: "r@x.test" },
  booking: { id: "a-1", type: "CLASS", title: "System design" },
  appointment: { id: "a-1", appointmentType: "CLASS" },
  refunds: [],
  disputes: [],
  creditNotes: [],
  earnings: [],
  refundReturnedTo: "BANK",
  digitalProductPurchase: null,
};
const OFFSET = { total: 0, limit: 20, offset: 0, hasMore: false };
const EXPERT = {
  expertProfileId: "e-1",
  earnings: { pendingPaise: 80_000, paidPaise: 0 },
  payouts: [],
  verifications: [],
  pan: null,
  panFailed: false,
  payoutsFrozen: false,
  strikes: null,
  collaborations: [],
};
/** The read behind the case page and the case pane. */
function CaseProbe() {
  useCaseData(`c_${CASE}`);
  return null;
}

it.each([
  [
    "a person's payments",
    SECTION,
    { rows: [PAYMENT] },
    <PaymentsPanel
      key="p"
      userId={USER}
      person={{ name: "Riya", email: "r@x.test" }}
    />,
  ],
  [
    "the payments list",
    "/api/admin/payments",
    { payments: [], total: 0, page: 1, limit: 20, totalPages: 0 },
    <PaymentsList key="l" />,
  ],
  [
    "one payment",
    `/api/admin/payments/${PAYMENT.id}`,
    DETAIL,
    <PaymentDetailPage key="d" paymentId={PAYMENT.id} />,
  ],
  [
    "the refund dialog",
    `/api/admin/payments/${PAYMENT.id}`,
    DETAIL,
    <RefundDoorDialog
      key="r"
      door="issue"
      presetPaymentId={PAYMENT.id}
      onClose={vi.fn()}
    />,
  ],
  [
    "an expert's earnings and payouts",
    `/api/admin/users/${USER}/sections/expert`,
    EXPERT,
    <ExpertTab key="e" userId={USER} name="Dev" verification="VERIFIED" />,
  ],
  [
    "the earnings list",
    "/api/admin/earnings",
    { earnings: [], pagination: OFFSET, expert: null },
    <EarningsTab key="g" />,
  ],
  [
    "the payouts list",
    "/api/admin/payouts",
    { payouts: [], pagination: OFFSET },
    <PayoutsList key="o" />,
  ],
  [
    "a closed support case",
    `/api/staff/support-inbox/c_${CASE}`,
    { data: { status: "CLOSED" } },
    <CaseProbe key="c" />,
  ],
])(
  "%s reaches the server each time it is opened, with the app's own cache between the visits",
  (_, path, answer, screenOf) => readsEachOpen(screenOf, path, answer),
);

it("a trace shown again from the router's own copy is read again, and its links keep the case", () => {
  const trace = (
    <EntityTraceView
      mode="user"
      openId="0199a1b2-0000-7000-8000-0000000000dd"
      candidates={{
        userId: USER,
        name: "Riya",
        payments: [{ ...PAYMENT, status: "SUCCEEDED" }],
        appointments: [],
      }}
    />
  );
  const path = `/trace?kind=user&id=${USER}&case=${CASE}`;
  const first = renderConsole(trace, { path });
  expect(refresh).not.toHaveBeenCalled();
  expect(
    first.container.querySelector(`a[href*="id=${PAYMENT.id}&case=${CASE}"]`),
  ).not.toBeNull();
  first.unmount();
  renderConsole(trace, { path });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("one payment passes on the case it was opened for, to its people, earnings, payout, dispute and trace", async () => {
  serve({
    [`/api/admin/payments/${PAYMENT.id}`]: {
      ...DETAIL,
      disputes: [
        {
          id: "d-1",
          disputeId: "disp_1",
          amountPaise: 118_000,
          currency: "INR",
          status: "LOST",
          reason: "fraudulent",
          createdAt: PAYMENT.createdAt,
        },
      ],
      earnings: [
        {
          id: "e-1",
          expertProfileId: "cp-1",
          expertSharePaise: 90_000,
          platformFeePaise: 10_000,
          status: "PAID_OUT",
          expert: { id: "u-2", name: "Dev", email: "d@x.test" },
          payout: { id: "po-1", status: "COMPLETED" },
        },
      ],
    },
  });
  renderConsole(<PaymentDetailPage paymentId={PAYMENT.id} />, {
    path: `?case=${CASE}`,
  });
  await screen.findByRole("heading", { level: 1, name: /Riya/ });
  expectLinksToKeepCase(CASE, 5);
});

it("one payment's trace passes on the case it was opened for", () => {
  renderConsole(
    <TraceTimeline
      trace={{
        kind: "payment",
        id: PAYMENT.id,
        paymentIds: [PAYMENT.id, "0199a1b2-0000-7000-8000-0000000000ee"],
        appointmentId: null,
        customer: { id: USER, name: "Riya", email: "r@x.test" },
        buyerIds: [USER],
        userId: USER,
        rows: [],
        sources: [],
        sentryHref: null,
      }}
    />,
    { path: `/trace?kind=payment&id=${PAYMENT.id}&case=${CASE}` },
  );
  expectLinksToKeepCase(CASE, 3);
});

const VIEWS = {
  total: 2,
  views: [
    {
      id: "v-2",
      viewedAt: "2027-01-03T10:45:00.000Z",
      screen: "earnings",
      staff: { id: "s-1", name: "Asha", email: "asha@x.test" },
      customer: { id: "e-1", name: "Dev", email: "d@x.test" },
      supportCase: null,
    },
    {
      id: "v-1",
      viewedAt: "2027-01-03T10:40:00.000Z",
      screen: "person",
      staff: { id: "s-1", name: "Asha", email: "asha@x.test" },
      customer: { id: USER, name: "Riya", email: "r@x.test" },
      supportCase: { key: `c_${CASE}`, reference: "1042" },
    },
  ],
};

it("the list says who opened whose payments and for which case, and sends both filters", async () => {
  serve({ "/api/admin/payment-views": VIEWS });
  renderConsole(<PaymentViewsTab operators={[{ id: "s-1", name: "Asha" }]} />, {
    path: "/money/audit?view=opened&q=r%40x.test&actorUserId=s-1",
  });
  await row("Asha opened the payments of Riya");
  await row("Asha opened the earnings of Dev");
  expect(
    screen.getByRole("link", { name: "Who opened money records" }),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: "Case 1042" })).toHaveAttribute(
    "href",
    expect.stringContaining(`/support/c_${CASE}`),
  );
  expect(
    Object.fromEntries(reads("/api/admin/payment-views")[0].searchParams),
  ).toMatchObject({ customer: "r@x.test", actorUserId: "s-1" });
});

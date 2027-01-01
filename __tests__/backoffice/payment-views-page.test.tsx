/**
 * What a screen that shows payments sends, as the log's own parser reads it: the same open for every refetch, a new one
 * each time it is opened, and the case it was opened for. And the administrator's list of those opens.
 */
import { expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { reads, refresh, renderConsole, row, serve } from "./console-page";

import { PaymentViewsTab } from "@/components/dashboard/backoffice/money/PaymentViewsTab";
import { EntityTraceView } from "@/components/dashboard/backoffice/EntityTraceView";
import { RefundDoorDialog } from "@/components/dashboard/backoffice/money/RefundDoorDialog";
import { PaymentsList } from "@/components/dashboard/backoffice/payments/PaymentsList";
import { useCaseData } from "@/components/dashboard/backoffice/support/CaseConversation";
import { PaymentsPanel } from "@/components/dashboard/backoffice/users/PersonRecords";
import { PaymentDetailPage } from "@/components/dashboard/shared/PaymentDetailPage";
import { paymentViewOf } from "@/lib/backoffice/payment-views";
import { makeQueryClient } from "@/providers/ReactQueryProvider";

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
    "a closed support case",
    `/api/staff/support-inbox/c_${CASE}`,
    { data: { status: "CLOSED" } },
    <CaseProbe key="c" />,
  ],
])(
  "%s reaches the server each time it is opened, with the app's own cache between the visits",
  async (_, path, answer, screenOf) => {
    serve({ [path]: answer });
    const client = makeQueryClient();
    for (const visit of [1, 2, 3]) {
      const open = renderConsole(screenOf, {
        client,
        path: "/payments?q=r%40x.test",
      });
      await waitFor(() => expect(reads(path)).toHaveLength(visit));
      await waitFor(() => expect(client.isFetching()).toBe(0));
      open.unmount();
    }
    expect(new Set(opens().map((o) => o.viewId)).size).toBe(3);
    client.clear();
  },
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

const VIEWS = {
  total: 1,
  views: [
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
  expect(screen.getByRole("link", { name: "Case 1042" })).toHaveAttribute(
    "href",
    expect.stringContaining(`/support/c_${CASE}`),
  );
  expect(
    Object.fromEntries(reads("/api/admin/payment-views")[0].searchParams),
  ).toMatchObject({ customer: "r@x.test", actorUserId: "s-1" });
});

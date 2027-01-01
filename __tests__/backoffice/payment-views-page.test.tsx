/**
 * What a screen that shows payments sends, as the log's own parser reads it: the same open for every refetch, a new one
 * each time it is opened, and the case it was opened for. And the administrator's list of those opens.
 */
import { expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { reads, renderConsole, row, serve } from "./console-page";

import { PaymentViewsTab } from "@/components/dashboard/backoffice/money/PaymentViewsTab";
import { PaymentsPanel } from "@/components/dashboard/backoffice/users/PersonRecords";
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

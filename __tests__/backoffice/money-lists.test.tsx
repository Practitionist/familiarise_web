/**
 * The Payments, Mentorships, Refunds and Disputes lists: what each asks its
 * route for, what a row says, and what a failed, empty or filtered read shows.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  push,
  reads,
  refusal,
  renderConsole,
  reply,
  row,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { DisputesPage } from "@/components/dashboard/shared/DisputesPage";
import { PaymentsPage } from "@/components/dashboard/shared/PaymentsPage";
import { RefundsPage } from "@/components/dashboard/shared/RefundsPage";
import { POST as cancelMentorship } from "@/app/api/admin/mentorships/route";

const DAY = 86_400_000;
const inDays = (days: number) =>
  new Date(Date.now() + days * DAY).toISOString();
const buyer = { id: "u-1", name: "Priya Anderson", email: "p@example.test" };
const paidWith = {
  id: "pay-row-1",
  paymentIntent: "order_1",
  gatewayPaymentId: "pay_1",
  buyer,
  booking: { id: "a-1", type: "CLASS", title: "System design" },
};

const payment = (over: object = {}) => ({
  id: "p-1",
  amountPaise: 150_050,
  currency: "INR",
  paymentIntent: "order_1",
  gatewayPaymentId: "pay_1",
  paymentGateway: "RAZORPAY",
  paymentMethod: "UPI",
  paymentStatus: "SUCCEEDED",
  isMockPayment: false,
  createdAt: "2026-12-09T04:00:00.000Z",
  buyer,
  booking: { id: "a-1", type: "CONSULTATION", title: "Career coaching" },
  productTitle: null,
  refunded: null,
  disputed: false,
  consumerInvoice: null,
  ...over,
});
const refund = (over: object = {}) => ({
  id: "r-1",
  refundId: "rfnd_1",
  amountPaise: 59_000,
  currency: "INR",
  status: "SUCCEEDED",
  reason: "charged twice",
  paymentGateway: "RAZORPAY",
  createdAt: inDays(-2.1),
  payment: paidWith,
  requestedBy: null,
  supportCase: null,
  ...over,
});
const dispute = (over: object = {}) => ({
  id: "d-1",
  disputeId: "disp_1",
  amountPaise: 150_000,
  currency: "INR",
  status: "NEEDS_RESPONSE",
  reason: "fraudulent",
  paymentGateway: "RAZORPAY",
  dueAt: null,
  createdAt: "2026-11-01T04:00:00.000Z",
  evidenceSubmittedAt: null,
  assignedTo: null,
  payment: { ...paidWith, buyer: { ...buyer, email: null } },
  receipt: null,
  ...over,
});
const mentorship = (over: object = {}) => ({
  id: "pay-1",
  paymentId: "pay-1",
  userId: "u-1",
  userName: "Asha Rao",
  userEmail: "asha@example.test",
  expertUserId: "u-2",
  expertName: "Rohan Kapoor",
  planTitle: "Career coaching, monthly",
  startDate: "2026-10-01T00:00:00Z",
  endDate: null,
  status: "active",
  createdAt: "2026-10-01T00:00:00Z",
  mentorshipId: "sub-1",
  appointmentId: "a-9",
  ...over,
});

const paged = (rows: object, total: number) => ({
  ...rows,
  total,
  page: 1,
  limit: 20,
  totalPages: 1,
});
const paymentsBody = (rows: object[]) => paged({ payments: rows }, rows.length);
const refundsBody = (rows: object[]) =>
  paged(
    { refunds: rows, stats: { pendingCount: 4, failedCount: 1 } },
    rows.length,
  );
const disputesBody = (rows: object[], dueThisWeek = 0) =>
  paged({ disputes: rows, dueThisWeek }, rows.length);
const mentorshipsBody = (rows: object[]) => ({
  mentorships: rows,
  stats: { activeCount: 1, expiringCount: 0, expiredCount: 0 },
  pagination: { total: rows.length, limit: 20, offset: 0, hasMore: false },
});
const NEEDS = "/api/admin/refunds/needs-human";
const queryOf = (path: string) =>
  Object.fromEntries(reads(path)[0].searchParams);

describe.each([
  {
    name: "Payments",
    path: "/api/admin/payments",
    page: <PaymentsPage />,
    one: paymentsBody([payment()]),
    none: paymentsBody([]),
    url: "status=SUCCEEDED&type=mentorship&q=pay_1&from=2026-12-09&to=2026-12-09&page=2",
    asks: {
      status: "SUCCEEDED",
      type: "mentorship",
      search: "pay_1",
      from: "2026-12-09",
      to: "2026-12-09",
      page: "2",
      limit: "20",
    },
    unknown: "status=PAID&type=gift&from=2026-02-31&gateway=STRIPE",
    plain: { page: "1", limit: "20" },
    empty: "No payments yet",
    failed: "Payments could not be loaded",
    opens: "/dashboard/admin/payments/p-1",
  },
  {
    name: "Refunds",
    path: "/api/admin/refunds",
    page: <RefundsPage />,
    one: refundsBody([refund()]),
    none: refundsBody([]),
    url: "status=SUCCEEDED&q=rfnd_1&from=2026-12-09&to=2026-12-09",
    asks: {
      status: "SUCCEEDED",
      search: "rfnd_1",
      from: "2026-12-09",
      to: "2026-12-09",
      page: "1",
      limit: "20",
    },
    unknown: "status=SENT",
    plain: { page: "1", limit: "20" },
    empty: "No refunds yet",
    failed: "Refunds could not be loaded",
    opens: "/dashboard/admin/payments/pay-row-1",
  },
  {
    name: "Disputes",
    path: "/api/admin/disputes",
    page: <DisputesPage />,
    one: disputesBody([dispute()]),
    none: disputesBody([]),
    // Every dispute is no state at all.
    url: "state=all&q=disp_1&from=2026-12-01&to=2026-12-09",
    asks: {
      search: "disp_1",
      from: "2026-12-01",
      to: "2026-12-09",
      page: "1",
      limit: "20",
    },
    unknown: "state=WARNING_CLOSED",
    // It opens on the set the menu's badge counts.
    plain: { state: "open", page: "1", limit: "20" },
    empty: "No open disputes",
    failed: "Disputes could not be loaded",
    opens: "/dashboard/admin/disputes/d-1",
  },
])("$name", (list) => {
  const answer = (body: unknown) =>
    serve({ [list.path]: body, [NEEDS]: { items: [] } });

  it("sends every filter the address holds, and exports the same without its page", async () => {
    answer(list.one);
    URL.createObjectURL = vi.fn(() => "blob:test");
    URL.revokeObjectURL = vi.fn();
    renderConsole(list.page, { path: `?${list.url}` });
    await screen.findByRole("link", { name: "Priya Anderson" });
    expect(queryOf(list.path)).toEqual(list.asks);
    press("Download CSV");
    await waitFor(() => expect(reads(list.path)).toHaveLength(2));
    const { page: _page, limit: _limit, ...filters } = list.asks;
    expect(Object.fromEntries(reads(list.path)[1].searchParams)).toEqual({
      ...filters,
      format: "csv",
    });
  });

  it("drops a filter it does not know rather than sending it", async () => {
    answer(list.none);
    renderConsole(list.page, { path: `?${list.unknown}` });
    await waitFor(() => expect(reads(list.path)).toHaveLength(1));
    expect(queryOf(list.path)).toEqual(list.plain);
  });

  it("says a failed read failed and reads again on request, never that there is nothing", async () => {
    let ok = false;
    answer(() => (ok ? list.none : reply(500, {})));
    renderConsole(list.page);
    expect(await screen.findByText(list.failed)).toBeInTheDocument();
    expect(screen.queryByText(list.empty)).toBeNull();
    ok = true;
    press(/Try again/);
    expect(await screen.findByText(list.empty)).toBeInTheDocument();
  });

  it("offers to clear filters that match nothing", async () => {
    answer(list.none);
    renderConsole(list.page, { path: "?q=nobody" });
    expect(
      await screen.findByText("Nothing matches these filters"),
    ).toBeInTheDocument();
    expect(screen.queryByText(list.empty)).toBeNull();
  });

  it("opens a row by its link, and by j and Enter", async () => {
    answer(list.one);
    renderConsole(list.page);
    expect(
      await screen.findByRole("link", { name: "Priya Anderson" }),
    ).toHaveAttribute("href", list.opens);
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(push).toHaveBeenCalledWith(list.opens);
  });

  it("offers downloads to an admin only", async () => {
    answer(list.one);
    renderConsole(list.page, { role: "STAFF" });
    await screen.findByRole("link", { name: "Priya Anderson" });
    expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
  });
});

describe("a payment's row", () => {
  it("says what was bought and how it stands", async () => {
    serve({
      "/api/admin/payments": paymentsBody([
        payment({ refunded: "PART", disputed: true }),
        payment({
          id: "p-2",
          booking: null,
          productTitle: "Interview questions",
          refunded: "FULL",
          buyer: { ...buyer, name: "Sana Qureshi" },
        }),
      ]),
    });
    renderConsole(<PaymentsPage />);
    const first = await row("Priya Anderson");
    expect(first.getByText(/Career coaching/)).toBeInTheDocument();
    expect(first.getByText("₹1,500.50")).toBeInTheDocument();
    expect(first.getByText("Part refunded")).toBeInTheDocument();
    expect(first.getByText("Disputed")).toBeInTheDocument();
    const second = await row("Sana Qureshi");
    expect(second.getByText(/Interview questions/)).toBeInTheDocument();
    expect(second.getByText("Refunded")).toBeInTheDocument();
    expect(second.queryByText("Disputed")).toBeNull();
  });
});

describe("a refund's row", () => {
  it("says who started it, how long an open one has waited, and links its case", async () => {
    serve({
      "/api/admin/refunds": refundsBody([
        refund(),
        refund({
          id: "r-2",
          refundId: "rfnd_2",
          status: "PENDING",
          requestedBy: { id: "s-1", name: "Arjun Mehta", email: null },
          supportCase: { id: "case-1", referenceNumber: "FAM-42" },
        }),
      ]),
      [NEEDS]: { items: [] },
    });
    renderConsole(<RefundsPage />);
    const open = await row("rfnd_2");
    expect(
      open.getByText(/started by Arjun Mehta · waiting 2 days/),
    ).toBeInTheDocument();
    expect(open.getByRole("link", { name: "case FAM-42" })).toHaveAttribute(
      "href",
      "/dashboard/admin/support/c_case-1",
    );
    const done = await row("rfnd_1");
    expect(done.getByText(/started by the system/)).toBeInTheDocument();
    expect(done.queryByText(/waiting/)).toBeNull();
  });

  it("gives staff the list alone: nothing to send, and no read of what is stuck", async () => {
    serve({ "/api/admin/refunds": refundsBody([refund()]) });
    renderConsole(<RefundsPage />, { role: "STAFF" });
    await row("rfnd_1");
    expect(screen.queryByText("Needs you")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Refund a|Give s/ }),
    ).toBeNull();
    expect(reads(NEEDS)).toHaveLength(0);
  });
});

describe("a dispute's row", () => {
  it("counts down while it waits on us, and gives no deadline once evidence is with the bank", async () => {
    serve({
      "/api/admin/disputes": disputesBody(
        [
          dispute({
            dueAt: inDays(-2.5),
            assignedTo: { id: "viewer-1", name: "Me" },
          }),
          dispute({ id: "d-2", disputeId: "disp_2", dueAt: inDays(1.5) }),
          dispute({
            id: "d-3",
            disputeId: "disp_3",
            status: "UNDER_REVIEW",
            dueAt: inDays(-1),
            evidenceSubmittedAt: inDays(-3),
            assignedTo: { id: "x", name: "Meera Iyer" },
          }),
          dispute({ id: "d-4", disputeId: "disp_4", status: "WARNING_CLOSED" }),
        ],
        2,
      ),
    });
    renderConsole(<DisputesPage />);
    const late = await row("disp_1");
    expect(late.getByText("Evidence: Overdue by 3 days")).toBeInTheDocument();
    expect(late.getByText(/with you/)).toBeInTheDocument();
    const soon = await row("disp_2");
    expect(soon.getByText("Evidence: 2 days left")).toBeInTheDocument();
    expect(soon.getByText(/nobody has it/)).toBeInTheDocument();
    const sentIn = await row("disp_3");
    expect(sentIn.getByText("With the bank")).toBeInTheDocument();
    expect(
      sentIn.getByText(/with Meera Iyer .* evidence sent/),
    ).toBeInTheDocument();
    expect(sentIn.queryByText(/left|Overdue/)).toBeNull();
    expect((await row("disp_4")).getByText("Closed")).toBeInTheDocument();
    expect(
      screen.getByText("2 need our evidence within a week"),
    ).toBeInTheDocument();
  });

  it("offers an email search only to a viewer who is sent payers' emails", async () => {
    serve({ "/api/admin/disputes": disputesBody([]) });
    renderConsole(<DisputesPage />, { role: "STAFF" });
    expect(
      await screen.findByPlaceholderText("Dispute or payment number"),
    ).toBeInTheDocument();
  });
});

describe("Mentorships", () => {
  const PATH = "/api/admin/mentorships";
  const at = { path: "?tab=mentorships&status=active" };

  it("reads its own list, and links each plan's booking", async () => {
    serve({ [PATH]: mentorshipsBody([mentorship()]) });
    renderConsole(<PaymentsPage />, at);
    const plan = await row("Asha Rao");
    expect(queryOf(PATH)).toEqual({
      status: "active",
      limit: "20",
      offset: "0",
    });
    expect(reads("/api/admin/payments")).toHaveLength(0);
    expect(plan.getByText(/with Rohan Kapoor/)).toBeInTheDocument();
    expect(
      plan.getByRole("link", { name: "Open the booking" }),
    ).toHaveAttribute("href", "/dashboard/admin/appointments/a-9");
  });

  it("cancels a booked one through the booking's own door, with its quote and the typed word", async () => {
    serve({
      [PATH]: mentorshipsBody([mentorship()]),
      "/api/appointments/a-9/cancel/preview": {
        refundPct: 100,
        estimatedRefundPaise: 400_000,
        currency: "INR",
        hoursUntilNextSession: 72,
        prorated: true,
        fundingRail: "GATEWAY",
      },
      "POST /api/staff/appointments/a-9/cancel": {},
    });
    renderConsole(<PaymentsPage />, at);
    press("Cancel it", await row("Asha Rao"));
    const shown = await dialog();
    fireEvent.change(shown.getByLabelText(/^Reason/), {
      target: { value: "the learner asked for it" },
    });
    type(/to confirm/, "CANCEL");
    await confirm("Cancel booking");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({
      url: "/api/staff/appointments/a-9/cancel",
      body: {
        expectedRefundPaise: 400_000,
        confirm: "CANCEL",
        reason: "the learner asked for it",
      },
    });
  });

  it("only marks one with no booking cancelled, says no money moves, and shows a refusal", async () => {
    serve({
      [PATH]: mentorshipsBody([mentorship({ appointmentId: null })]),
      [`POST ${PATH}`]: refusal("CONFLICT", "It is already cancelled."),
    });
    renderConsole(<PaymentsPage />, at);
    press("Cancel it", await row("Asha Rao"));
    const shown = await dialog();
    expect(shown.getByText(/No money moves/)).toBeInTheDocument();
    fireEvent.change(shown.getByLabelText(/^Reason/), {
      target: { value: "bought twice" },
    });
    await confirm("Cancel mentorship");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: "It is already cancelled." }),
      ),
    );
    expect(bodyOf(cancelMentorship).parse(sent()[0].body)).toMatchObject({
      mentorshipId: "sub-1",
      action: "CANCEL",
    });
  });
});

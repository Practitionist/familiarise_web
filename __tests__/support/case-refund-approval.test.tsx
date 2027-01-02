import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockToast = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: unknown[]) => mockPost(...args),
}));

import { CaseRefundRecommendSchema } from "../../schemas/support-refund-recommend";
import { StaffCaseResolution } from "../../components/support/resolution/StaffCaseResolution";
import type { CaseResolution } from "../../components/support/resolution/resolution-data";
import { STAFF_REFUND_ROLLING_PAISE } from "../../lib/support/staff-refund-limits";
import { supportKeys } from "../../lib/support/support-keys";
import { formatCurrencyAmount } from "../../utils/formatting";

const LONG_AGO = "2026-01-01T00:00:00.000Z";
const recommendation: CaseResolution["recommendations"][number] = {
  id: "rec_1",
  paymentId: "pay_1",
  amountPaise: 300_000,
  reason: "Session not delivered",
  isApproved: null,
  decidedAt: null,
  releasesSeat: false,
  sessionsRemoved: null,
  purpose: null,
  voidedAt: null,
  voidedById: null,
  refund: null,
};
const base: CaseResolution = {
  decisions: [],
  recommendations: [recommendation],
  holds: [],
  memberCharges: [],
  evidenceRequests: [],
  recipients: [],
  canManage: true,
  canExecuteMoney: true,
  canManageHolds: true,
  canVoidRecommendations: true,
  refundLimitPaise: null,
  ownershipScope: "PERSONAL",
  updatedAt: "2026-10-20T12:00:00.000Z",
  caseKind: "INCIDENT",
  isAppeal: false,
  legalHoldAt: null,
  isAdmin: false,
  planRefund: null,
};

let preview = {
  refundablePaise: 300_000,
  amountPaise: 300_000,
  rail: "GATEWAY",
  blockedReason: null as string | null,
  note: null as string | null,
  committedPaise: 0,
  memberCharges: [] as { newPaise: number; priorPaise: number }[],
  roomLeftPaise: null as number | null,
  purpose: null as string | null,
  sessionsRemoved: null as number | null,
  coveredSessions: [] as { id: string; startsAt: string }[],
};
// A radio measures itself; jsdom has no ResizeObserver.
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const originalFetch = global.fetch;
const originalUuid = Object.getOwnPropertyDescriptor(
  global.crypto,
  "randomUUID",
);

beforeEach(() => {
  preview = {
    refundablePaise: 300_000,
    amountPaise: 300_000,
    rail: "GATEWAY",
    blockedReason: null,
    note: null,
    committedPaise: 0,
    memberCharges: [],
    roomLeftPaise: null,
    purpose: null,
    sessionsRemoved: null,
    coveredSessions: [],
  };
  Object.defineProperty(global.crypto, "randomUUID", {
    configurable: true,
    value: () => "00000000-0000-4000-8000-000000000001",
  });
  global.fetch = vi.fn().mockImplementation(async function (input: string) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: input.includes("/preview") ? preview : base }),
    };
  });
  mockToast.mockClear();
  mockPost.mockReset().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: { ok: true } }),
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalUuid)
    Object.defineProperty(global.crypto, "randomUUID", originalUuid);
  else Reflect.deleteProperty(global.crypto, "randomUUID");
});

function renderPanel(resolution: CaseResolution, paymentId?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(supportKeys.resolution("case_1"), resolution);
  client.setQueryData(supportKeys.workspace("case_1"), {
    updatedAt: resolution.updatedAt,
  });
  render(
    <QueryClientProvider client={client}>
      <StaffCaseResolution
        caseId="case_1"
        payment={paymentId ? paymentOf(paymentId) : undefined}
      />
    </QueryClientProvider>,
  );
  // The refund's recommendations and form sit in the dialog its line opens.
  fireEvent.click(screen.getByRole("button", { name: "Refund" }));
  return client;
}

const paymentOf = (id: string) => ({
  id,
  amountPaise: 300_000,
  currency: "INR",
  status: "SUCCEEDED",
  createdAt: LONG_AGO,
  rail: "GATEWAY" as const,
  buyerId: "buyer-1",
  payerName: "Meera Iyer",
});

function sentBody() {
  const init = mockPost.mock.calls[0][1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

it("shows a chargeback block from the preview and refuses to confirm", async () => {
  preview.blockedReason = "A gateway chargeback is active";
  const client = renderPanel(base);
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  const dialog = await screen.findByRole("alertdialog", {
    name: "Review refund",
  });
  expect(within(dialog).getByRole("alert")).toHaveTextContent(
    "This refund can’t be sent. A gateway chargeback is active.",
  );
  fireEvent.change(screen.getByLabelText("Refund review reason"), {
    target: { value: "Session not delivered" },
  });
  expect(
    screen.getByRole("button", { name: "Confirm refund review" }),
  ).toBeDisabled();
  client.clear();
});

it("explains a 100% discount booking's ₹0 ending and lets it be confirmed", async () => {
  preview = {
    ...preview,
    refundablePaise: 0,
    amountPaise: 0,
    rail: "CREDITS",
    note: "This booking was free with a discount code; ending it returns no money but reverses the expert's earnings.",
  };
  const client = renderPanel(base);
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  const dialog = await screen.findByRole("alertdialog", {
    name: "Review refund",
  });
  expect(dialog).toHaveTextContent(/free with a discount code/);
  expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Refund review reason"), {
    target: { value: "Session not delivered" },
  });
  expect(
    screen.getByRole("button", { name: "Confirm refund review" }),
  ).toBeEnabled();
  client.clear();
});

it("names what goes back to the member's own card, and blocks staff when that payment passes the limit", async () => {
  preview.amountPaise = 54_000;
  preview.memberCharges = [{ newPaise: 335_400, priorPaise: 167_700 }];
  const client = renderPanel({ ...base, refundLimitPaise: 500_000 }, "pay_1");
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  await screen.findByRole("alertdialog", {
    name: "Review refund to Meera Iyer",
  });
  expect(
    screen.getByText(/₹3,354\.00 the learner paid .* goes back to their card/),
  ).toBeInTheDocument();
  expect(screen.getByText(/past your ₹5,000(\.00)? limit/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Refund review reason"), {
    target: { value: "Session not delivered" },
  });
  expect(
    screen.getByRole("button", { name: "Confirm refund review" }),
  ).toBeDisabled();
  client.clear();
});

it("tells staff their per-payment limit and blocks a review past it", async () => {
  preview.committedPaise = 300_000;
  const client = renderPanel({ ...base, refundLimitPaise: 500_000 }, "pay_1");
  expect(
    screen.getByText(/You can send up to ₹5,000(\.00)? on one payment/),
  ).toBeInTheDocument();
  expect(screen.getByText(/An admin sends more/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  await screen.findByRole("alertdialog", {
    name: "Review refund to Meera Iyer",
  });
  expect(screen.getByText(/past your ₹5,000(\.00)? limit/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Refund review reason"), {
    target: { value: "Session not delivered" },
  });
  expect(
    screen.getByRole("button", { name: "Confirm refund review" }),
  ).toBeDisabled();
  client.clear();
});

it("tells a staff reviewer how much they can still refund today, from the preview", async () => {
  preview.roomLeftPaise = 320_000;
  const client = renderPanel({ ...base, refundLimitPaise: 500_000 }, "pay_1");
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  const dialog = await screen.findByRole("alertdialog", {
    name: "Review refund to Meera Iyer",
  });
  expect(dialog).toHaveTextContent(
    /You can refund up to ₹3,200(\.00)? more\. Your limit counts the last 24 hours\./,
  );
  client.clear();
});

it("blocks a staff review larger than what is left of the rolling limit, and names the limit", async () => {
  preview.roomLeftPaise = 200_000;
  const client = renderPanel({ ...base, refundLimitPaise: 500_000 }, "pay_1");
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  const dialog = await screen.findByRole("alertdialog", {
    name: "Review refund to Meera Iyer",
  });
  const limit = formatCurrencyAmount(STAFF_REFUND_ROLLING_PAISE, "INR");
  expect(within(dialog).getByRole("alert")).toHaveTextContent(
    `This refund is more than the ₹2,000.00 left of your ${limit} limit for the last 24 hours. Ask an admin to send it.`,
  );
  fireEvent.change(screen.getByLabelText("Refund review reason"), {
    target: { value: "Session not delivered" },
  });
  expect(
    screen.getByRole("button", { name: "Confirm refund review" }),
  ).toBeDisabled();
  client.clear();
});

it("asks for REFUND on a cash refund of ₹10,000 or more, says it cannot be undone, and sends the word", async () => {
  preview = { ...preview, refundablePaise: 1_500_000, amountPaise: 1_500_000 };
  const client = renderPanel({
    ...base,
    recommendations: [{ ...recommendation, amountPaise: 1_500_000 }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  const dialog = await screen.findByRole("alertdialog", {
    name: "Review refund",
  });
  expect(within(dialog).getByRole("note")).toHaveTextContent(
    "A refund cannot be undone.",
  );
  fireEvent.change(screen.getByLabelText("Refund review reason"), {
    target: { value: "Session not delivered" },
  });
  const confirm = screen.getByRole("button", { name: "Confirm refund review" });
  expect(confirm).toBeDisabled();
  fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  await waitFor(() => expect(mockPost).toHaveBeenCalled());
  expect(sentBody()).toMatchObject({
    action: "REVIEW_REFUND",
    approve: true,
    confirm: "REFUND",
  });
  client.clear();
});

it("shows an admin reviewer no room-left line, since no limit binds them", async () => {
  preview.roomLeftPaise = null;
  const client = renderPanel(base, "pay_1");
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  const dialog = await screen.findByRole("alertdialog", {
    name: "Review refund to Meera Iyer",
  });
  expect(dialog).not.toHaveTextContent(/You can refund up to/);
  client.clear();
});

it("takes a preview without the room-left figure as unavailable, not as no limit", async () => {
  const { roomLeftPaise: _omitted, ...withoutRoom } = preview;
  (global.fetch as Mock).mockImplementation(async function (input: string) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: input.includes("/preview") ? withoutRoom : base,
      }),
    };
  });
  const client = renderPanel(base, "pay_1");
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Refund preview unavailable" }),
    ),
  );
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  client.clear();
});

it("shows what the refund is for where it is approved: the purpose, or the sessions ticked", async () => {
  preview.purpose = "GOODWILL";
  renderPanel(base);
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  let dialog = within(await screen.findByRole("alertdialog"));
  expect(dialog.getByText(/^Goodwill, on top:/)).toBeInTheDocument();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));

  preview = {
    ...preview,
    purpose: null,
    sessionsRemoved: 2,
    coveredSessions: [{ id: "occ_1", startsAt: "2026-12-01T10:00:00.000Z" }],
  };
  fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
  dialog = within(await screen.findByRole("alertdialog"));
  const heading = dialog.getByText(
    "Lost sessions ticked, of 2 taken off the plan",
  );
  expect(heading.parentElement?.textContent).toMatch(/1 Dec 2026/);
});

it("retries a FAILED refund through a fresh preview, and confirms both of its amounts", async () => {
  preview.memberCharges = [
    { newPaise: 335_400, priorPaise: 0 },
    { newPaise: 100, priorPaise: 0 },
  ];
  const client = renderPanel({
    ...base,
    recommendations: [
      {
        ...recommendation,
        isApproved: true,
        decidedAt: LONG_AGO,
        refund: { id: "ref_1", status: "FAILED" },
      },
    ],
  });
  fireEvent.click(screen.getByRole("button", { name: "Retry refund" }));
  await screen.findByRole("alertdialog", { name: "Review refund" });
  expect(global.fetch).toHaveBeenCalledWith(
    "/api/support/cases/case_1/recommendations/rec_1/preview",
  );
  fireEvent.change(screen.getByLabelText("Refund review reason"), {
    target: { value: "Gateway timeout, retrying" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Confirm refund review" }),
  );
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  expect(sentBody()).toMatchObject({
    action: "REVIEW_REFUND",
    recommendationId: "rec_1",
    approve: true,
    expectedRefundablePaise: 300_000,
    expectedMemberPaise: 335_500,
  });
  client.clear();
});

it("offers Void only on approved refunds that are not live, behind a reasoned confirm", async () => {
  const client = renderPanel({
    ...base,
    recommendations: [
      {
        ...recommendation,
        id: "rec_cancelled",
        isApproved: true,
        decidedAt: LONG_AGO,
        refund: { id: "ref_2", status: "CANCELLED" },
      },
      {
        ...recommendation,
        id: "rec_sent",
        isApproved: true,
        decidedAt: LONG_AGO,
        refund: { id: "ref_3", status: "SUCCEEDED" },
      },
    ],
  });
  const voids = screen.getAllByRole("button", { name: "Void" });
  expect(voids).toHaveLength(1);
  expect(
    screen.queryByRole("button", { name: "Retry refund" }),
  ).not.toBeInTheDocument();
  fireEvent.click(voids[0]);
  await screen.findByRole("alertdialog", {
    name: "Void this approved refund?",
  });
  const confirm = screen.getByRole("button", { name: "Void refund" });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Reason for voiding"), {
    target: { value: "Customer accepted a rebooking" },
  });
  fireEvent.click(confirm);
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  expect(sentBody()).toMatchObject({
    action: "VOID_RECOMMENDATION",
    recommendationId: "rec_cancelled",
    reason: "Customer accepted a rebooking",
  });
  client.clear();
});

it("hides Void from staff without the admin permission", () => {
  const client = renderPanel({
    ...base,
    canVoidRecommendations: false,
    recommendations: [
      {
        ...recommendation,
        isApproved: true,
        decidedAt: LONG_AGO,
        refund: { id: "ref_1", status: "FAILED" },
      },
    ],
  });
  expect(
    screen.queryByRole("button", { name: "Void" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry refund" })).toBeVisible();
  client.clear();
});

it("keeps the seat unless staff explicitly release it, and says what a full refund ends", async () => {
  const client = renderPanel(base, "pay_1");
  const seat = screen.getByLabelText("Also take away their place");
  expect(seat).not.toBeChecked();
  expect(seat).toHaveAccessibleDescription(
    /they keep their place, unless this gives back everything left.*lose the sessions and recordings.*A part refund does not cancel the booking/,
  );
  fireEvent.change(screen.getByLabelText("Amount (₹)"), {
    target: { value: "1500" },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "Partial delivery" },
  });
  fireEvent.click(seat);
  fireEvent.click(screen.getByRole("button", { name: "Recommend refund" }));
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  expect(sentBody()).toMatchObject({
    action: "RECOMMEND_REFUND",
    paymentId: "pay_1",
    amountPaise: 150_000,
    releasesSeat: true,
  });
  client.clear();
});

it.each([
  ["everything left", 300_000, true],
  ["part of it", 200_000, false],
])(
  "the review of %s says before confirming whether the booking ends",
  async (_case, amountPaise, ends) => {
    preview.amountPaise = amountPaise;
    const client = renderPanel(base, "pay_1");
    fireEvent.click(screen.getByRole("button", { name: "Review refund" }));
    await screen.findByRole("button", { name: "Confirm refund review" });
    const line = screen.queryByText(/everything left, so it ends/);
    if (ends) expect(line).toHaveTextContent(/still to come is cancelled/);
    else expect(line).toBeNull();
    client.clear();
  },
);

it("keeps a hold reason out of the refund recommendation and explains an empty hold", () => {
  const client = renderPanel(
    {
      ...base,
      holds: [
        {
          id: "evt_hold",
          paymentId: "pay_1",
          reason: "Chargeback opened",
          createdAt: LONG_AGO,
          releasedAt: null,
          earningsHeld: 0,
        },
      ],
    },
    "pay_1",
  );
  const close = () =>
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
  close();
  fireEvent.click(
    screen.getByRole("button", { name: "See hold on the payout" }),
  );
  expect(screen.getByText("No unpaid earnings to hold")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Hold payout" }));
  fireEvent.change(screen.getByLabelText("Reason: Hold payout"), {
    target: { value: "Second chargeback" },
  });
  close();
  fireEvent.click(screen.getByRole("button", { name: "Refund" }));
  expect(screen.getByLabelText("Reason")).toHaveValue("");
  client.clear();
});

describe("a plan payment's refund priced in sessions", () => {
  // ₹15,600 for 78 sessions; 9 refunded nowhere yet; 60 not held.
  const planCase: CaseResolution = {
    ...base,
    recommendations: [],
    planRefund: {
      paymentId: "pay_1",
      refundablePaise: 1_560_000,
      shares: Array.from({ length: 60 }, (_, i) => ({
        paise: (i + 1) * 20_000,
        memberPaise: 0,
      })),
      sessionsTotal: 78,
      sessionsRefunded: 0,
      removable: 60,
      voided: [],
    },
  };

  it("shows the per-session math and sends the session count with its share", async () => {
    renderPanel(planCase, "pay_1");
    fireEvent.change(await screen.findByLabelText("Sessions to refund"), {
      target: { value: "9" },
    });
    expect(
      screen.getByText(
        /9 of 78 sessions × about ₹200(\.00)? each = ₹1,800(\.00)?/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/69 stay on it/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Amount (₹)")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Reason"), {
      target: { value: "The expert missed nine sessions" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Recommend refund" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(sentBody()).toMatchObject({
      action: "RECOMMEND_REFUND",
      paymentId: "pay_1",
      amountPaise: 180_000,
      sessions: 9,
    });
  });

  it("refuses more sessions than the plan has unheld", async () => {
    renderPanel(planCase, "pay_1");
    fireEvent.change(await screen.findByLabelText("Sessions to refund"), {
      target: { value: "61" },
    });
    expect(
      screen.getByText(
        /Enter 1 to 60: only sessions not yet booked or delivered/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Recommend refund" }),
    ).toBeDisabled();
  });

  it("says nothing is left by count, and locks the box, when no session is removable", async () => {
    renderPanel(
      {
        ...planCase,
        planRefund: {
          paymentId: "pay_1",
          refundablePaise: 1_560_000,
          shares: [],
          sessionsTotal: 78,
          sessionsRefunded: 18,
          removable: 0,
          voided: [],
        },
      },
      "pay_1",
    );
    expect(await screen.findByLabelText("Sessions to refund")).toBeDisabled();
    expect(
      screen.getByText(
        "Nothing is left to refund by session count on this plan.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Enter 1 to 0/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Amount (₹)")).toBeInTheDocument();
  });

  it("keeps the money-only form for a payment that is not a plan", async () => {
    renderPanel(base, "pay_1");
    expect(await screen.findByLabelText("Amount (₹)")).toBeInTheDocument();
    expect(
      screen.queryByLabelText("Sessions to refund"),
    ).not.toBeInTheDocument();
  });

  it("asks what an amount is for with nothing chosen, and sends the choice in a body the route accepts", async () => {
    renderPanel(planCase, "pay_1");
    fireEvent.change(await screen.findByLabelText("Amount (₹)"), {
      target: { value: "500" },
    });
    fireEvent.change(screen.getByLabelText("Reason"), {
      target: { value: "Sorry for the delay" },
    });
    const send = screen.getByRole("button", { name: "Recommend refund" });
    for (const option of screen.getAllByRole("radio"))
      expect(option).not.toBeChecked();
    expect(send).toBeDisabled();

    fireEvent.click(screen.getByLabelText("Goodwill, on top"));
    fireEvent.click(send);

    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(CaseRefundRecommendSchema.parse(sentBody())).toMatchObject({
      action: "RECOMMEND_REFUND",
      amountPaise: 50_000,
      purpose: "GOODWILL",
    });
  });

  it("names the lost session a refund by count is for, and asks no purpose", async () => {
    const lost = "0192f0c1-0000-7000-8000-000000000001";
    renderPanel(
      {
        ...planCase,
        planRefund: {
          ...planCase.planRefund!,
          voided: [{ id: lost, startsAt: LONG_AGO }],
        },
      },
      "pay_1",
    );
    fireEvent.change(await screen.findByLabelText("Sessions to refund"), {
      target: { value: "1" },
    });
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Reason"), {
      target: { value: "The call dropped" },
    });
    fireEvent.click(
      screen
        .getByText("Which lost sessions is this for?")
        .closest("fieldset")!
        .querySelector("input")!,
    );
    fireEvent.click(screen.getByRole("button", { name: "Recommend refund" }));

    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    const sent = CaseRefundRecommendSchema.parse(sentBody());
    expect(sent).toMatchObject({ sessions: 1, coveredOccurrenceIds: [lost] });
    expect(sent).not.toHaveProperty("purpose");
  });
});

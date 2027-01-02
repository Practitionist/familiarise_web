import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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

import { StaffCaseResolution } from "../../components/support/resolution/StaffCaseResolution";
import {
  CaseDecisionSchema,
  SELF_REVIEW_REASON_MAX,
} from "../../schemas/support-case-decision";
import { WaiveChargeSchema } from "../../schemas/support-charge-waive";
import { rupeesToPaise } from "../../components/support/resolution/resolution-data";
import {
  invalidateSupportCase,
  supportKeys,
} from "../../lib/support/support-keys";

const STALE = "2026-10-20T12:00:00.000Z";
const FRESH = "2026-10-20T12:05:00.000Z";
const resolution = {
  decisions: [],
  recommendations: [],
  holds: [],
  memberCharges: [],
  evidenceRequests: [],
  recipients: [],
  canManage: true,
  canExecuteMoney: true,
  canManageHolds: true,
  canVoidRecommendations: false,
  refundLimitPaise: 500_000,
  ownershipScope: "ORG_OPERATIONS",
  updatedAt: STALE,
  caseKind: "INCIDENT",
  isAppeal: false,
  legalHoldAt: null,
  isAdmin: false,
};

const PAYMENT = {
  id: "pay_1",
  amountPaise: 180_000,
  currency: "INR",
  status: "SUCCEEDED",
  createdAt: STALE,
  rail: "GATEWAY" as const,
  buyerId: "buyer-1",
  payerName: "Meera Iyer",
};

/** Opens one line of "Put it right" by its button's name. */
const open = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

/** Applies a payout hold from its dialog, with its own reason. */
function holdPayout() {
  open("Hold it: the payout");
  fireEvent.change(screen.getByLabelText("Reason: Hold payout"), {
    target: { value: "Chargeback opened" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Hold this payout" }));
}

function client() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
}

function sentBody() {
  const init = mockPost.mock.calls[0][1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: resolution }),
  });
  mockPost.mockReset().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: { ok: true } }),
  });
  mockToast.mockClear();
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("supportKeys", () => {
  it("invalidates a case's whole subtree and the lists, not other cases", async () => {
    const qc = client();
    const keys = [
      supportKeys.workspace("a"),
      supportKeys.resolution("a"),
      supportKeys.attachments("a", "ev_1"),
      supportKeys.ownCase("a"),
      supportKeys.requestList("u", { page: 1 }),
      supportKeys.inboxStats(),
      supportKeys.thread("appt_1"),
      supportKeys.resolution("b"),
    ];
    for (const key of keys) qc.setQueryData(key, { ok: true });
    await invalidateSupportCase(qc, "a");
    const invalidated = keys.map((key) => qc.getQueryState(key)?.isInvalidated);
    expect(invalidated).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  });
});

describe("StaffCaseResolution", () => {
  it("sends the workspace's updatedAt, not the resolution query's stale copy", async () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    qc.setQueryData(supportKeys.workspace("case_1"), { updatedAt: FRESH });
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution caseId="case_1" payment={PAYMENT} />
      </QueryClientProvider>,
    );
    holdPayout();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(sentBody()).toMatchObject({
      action: "APPLY_HOLD",
      paymentId: "pay_1",
      reason: "Chargeback opened",
      expectedUpdatedAt: FRESH,
    });
    await waitFor(() =>
      expect(
        qc.getQueryState(supportKeys.workspace("case_1"))?.isInvalidated,
      ).toBe(true),
    );
    qc.clear();
  });

  it("waives a member's unpaid extra charge at the amount shown, and only reads one already waived", async () => {
    const qc = client();
    qc.setQueryData(supportKeys.workspace("case_1"), { updatedAt: FRESH });
    qc.setQueryData(supportKeys.resolution("case_1"), {
      ...resolution,
      memberCharges: [
        { id: "ch_1", amountPaise: 335_400, waivedAt: null, reason: null },
        {
          id: "ch_2",
          amountPaise: 131_924,
          waivedAt: STALE,
          reason: "The sound was bad",
        },
      ],
    });
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution caseId="case_1" payment={PAYMENT} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("The member has not paid ₹3,354.00")).toBeTruthy();
    open("Open the member’s extra charge");
    expect(screen.getByText(/The sound was bad/)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Waive ₹1,319.24" }),
    ).toBeNull();
    open("Waive ₹3,354.00");
    fireEvent.change(screen.getByLabelText("Reason: Waive ₹3,354.00"), {
      target: { value: "The expert came late" },
    });
    open("Waive this charge");
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(WaiveChargeSchema.parse(sentBody())).toMatchObject({
      action: "WAIVE_CHARGE",
      overageEventId: "ch_1",
      expectedPaise: 335_400,
      reason: "The expert came late",
    });
    qc.clear();
  });

  it("refetches an invalidated workspace before reading updatedAt", async () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    qc.setQueryDefaults(supportKeys.workspace("case_1"), {
      queryFn: async () => ({ updatedAt: FRESH }),
    });
    qc.setQueryData(supportKeys.workspace("case_1"), { updatedAt: STALE });
    await qc.invalidateQueries({ queryKey: supportKeys.workspace("case_1") });
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution caseId="case_1" payment={PAYMENT} />
      </QueryClientProvider>,
    );
    holdPayout();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(sentBody().expectedUpdatedAt).toBe(FRESH);
    qc.clear();
  });

  it.each<[string, "CREDITS" | "GATEWAY", boolean]>([
    ["forces the seat release for a credit-funded payment", "CREDITS", true],
    ["leaves the seat release to staff on a card payment", "GATEWAY", false],
  ])("%s", async (_case, rail, forced) => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    qc.setQueryData(supportKeys.workspace("case_1"), { updatedAt: FRESH });
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution caseId="case_1" payment={{ ...PAYMENT, rail }} />
      </QueryClientProvider>,
    );
    open("Refund");
    const seat = screen.getByLabelText(
      "Also take away their place",
    ) as HTMLInputElement;
    expect(seat.checked).toBe(forced);
    expect(seat.disabled).toBe(forced);
    expect(
      screen.queryByText(
        "Paid with credits: enter 0 to give all the credits back.",
      ) !== null,
    ).toBe(forced);
    fireEvent.change(screen.getByLabelText("Amount (₹)"), {
      target: { value: "0" },
    });
    fireEvent.change(screen.getByLabelText("Reason"), {
      target: { value: "Session not delivered" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Recommend refund" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(sentBody()).toMatchObject({
      action: "RECOMMEND_REFUND",
      paymentId: "pay_1",
      releasesSeat: forced,
    });
    qc.clear();
  });

  it("has no organization handover control", () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution caseId="case_1" />
      </QueryClientProvider>,
    );
    expect(screen.queryByText(/handover/i)).not.toBeInTheDocument();
    qc.clear();
  });

  it("records a decision only after a confirmation that previews it", async () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    qc.setQueryData(supportKeys.workspace("case_1"), { updatedAt: FRESH });
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution caseId="case_1" payment={PAYMENT} />
      </QueryClientProvider>,
    );
    open("Decide this case");
    fireEvent.change(screen.getByLabelText("What did you decide?"), {
      target: { value: "SERVICE_REMEDY" },
    });
    fireEvent.change(screen.getByLabelText("What the customer will read"), {
      target: { value: "We will rebook your session at no cost." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record decision" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Record this decision?",
    });
    expect(dialog).toHaveTextContent("Service remedy");
    expect(dialog).toHaveTextContent("We will rebook your session at no cost.");
    expect(dialog).toHaveTextContent("The customer can appeal until about");
    expect(mockPost).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Record decision and resolve" }),
    );
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(sentBody()).toMatchObject({
      action: "DECIDE",
      outcome: "SERVICE_REMEDY",
      explanation: "We will rebook your session at no cost.",
      expectedUpdatedAt: FRESH,
    });
    qc.clear();
  });
});

describe("StaffCaseResolution lifecycle", () => {
  const decided = {
    id: "dec_1",
    outcome: "NO_REMEDY",
    explanation: "Delivered as booked.",
    privateRationale: null,
    createdAt: STALE,
    appealUntil: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    supersedesDecisionId: null,
  };
  function renderWith(overrides: Record<string, unknown>) {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), {
      ...resolution,
      ...overrides,
    });
    qc.setQueryData(supportKeys.workspace("case_1"), { updatedAt: FRESH });
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution caseId="case_1" />
      </QueryClientProvider>,
    );
    const decidedAlready = (overrides.decisions as unknown[] | undefined)
      ?.length;
    open(decidedAlready ? "See the decision" : "Decide this case");
    return qc;
  }
  const outcomeOptions = () =>
    Array.from(
      (screen.getByLabelText("What did you decide?") as HTMLSelectElement)
        .options,
    ).map((option) => option.value);

  it("offers remedy outcomes on an incident", () => {
    const qc = renderWith({});
    expect(outcomeOptions()).toEqual([
      "NO_REMEDY",
      "SERVICE_REMEDY",
      "REFUND_APPROVED",
      "REFUND_DECLINED",
    ]);
    qc.clear();
  });

  it("offers only upheld or overturned on an appeal", () => {
    const qc = renderWith({ isAppeal: true });
    expect(outcomeOptions()).toEqual(["UPHELD", "OVERTURNED"]);
    qc.clear();
  });

  it("names the removal itself on a first-instance conduct removal", () => {
    const qc = renderWith({ reviewsRemoval: true });
    const select = screen.getByLabelText("What did you decide?");
    expect(
      Array.from((select as HTMLSelectElement).options).map((o) => o.text),
    ).toEqual(["Removal upheld", "Removal overturned"]);
    qc.clear();
    cleanup();
    const appeal = renderWith({ reviewsRemoval: true, isAppeal: true });
    expect(
      screen.getByRole("option", { name: "Original decision upheld" }),
    ).toBeInTheDocument();
    appeal.clear();
  });

  it("lets an admin supersede the decision in force", async () => {
    const qc = renderWith({ decisions: [decided], isAdmin: true });
    fireEvent.change(screen.getByLabelText("What did you decide?"), {
      target: { value: "SERVICE_REMEDY" },
    });
    fireEvent.change(screen.getByLabelText("What the customer will read"), {
      target: { value: "Corrected: we will rebook." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review decision" }));
    await screen.findByRole("alertdialog", {
      name: "Supersede this decision?",
    });
    fireEvent.click(screen.getByRole("button", { name: "Supersede decision" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(sentBody()).toMatchObject({
      action: "DECIDE",
      outcome: "SERVICE_REMEDY",
      supersedesDecisionId: "dec_1",
    });
    qc.clear();
  });

  it("asks the operator who made the appealed decision for a self-review reason, which the route's decision schema takes", async () => {
    const reason = "I am the only admin; I re-read the session record in full.";
    const qc = renderWith({ isAppeal: true, selfReviewRequired: true });
    fireEvent.change(screen.getByLabelText("What the customer will read"), {
      target: { value: "The original decision stands." },
    });
    fireEvent.change(
      screen.getByLabelText("Why you are reviewing your own decision"),
      {
        target: { value: reason },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Record decision" }));
    await screen.findByRole("alertdialog", { name: "Record this decision?" });
    fireEvent.click(
      screen.getByRole("button", { name: "Record decision and resolve" }),
    );
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(CaseDecisionSchema.parse(sentBody())).toMatchObject({
      action: "DECIDE",
      outcome: "UPHELD",
      selfReviewReason: reason,
    });
    qc.clear();
  });

  it("holds back a self-review reason over the schema's maximum", () => {
    const qc = renderWith({ isAppeal: true, selfReviewRequired: true });
    fireEvent.change(screen.getByLabelText("What the customer will read"), {
      target: { value: "The original decision stands." },
    });
    const field = screen.getByLabelText(
      "Why you are reviewing your own decision",
    );
    expect(field).toHaveAttribute("maxLength", String(SELF_REVIEW_REASON_MAX));
    fireEvent.change(field, {
      target: { value: "x".repeat(SELF_REVIEW_REASON_MAX + 1) },
    });
    expect(
      screen.getByRole("button", { name: "Record decision" }),
    ).toBeDisabled();
    fireEvent.change(field, {
      target: { value: "x".repeat(SELF_REVIEW_REASON_MAX) },
    });
    expect(
      screen.getByRole("button", { name: "Record decision" }),
    ).toBeEnabled();
    qc.clear();
  });

  it("shows no self-review field to an operator who did not make the appealed decision", () => {
    const qc = renderWith({ isAppeal: true });
    expect(
      screen.queryByLabelText("Why you are reviewing your own decision"),
    ).not.toBeInTheDocument();
    qc.clear();
  });

  it("closes supersede with the appeal window", () => {
    const qc = renderWith({
      decisions: [{ ...decided, appealUntil: STALE }],
      isAdmin: true,
    });
    expect(screen.queryByText("Supersede decision")).not.toBeInTheDocument();
    qc.clear();
  });

  it("gives only admins the legal hold toggle, which patches the case", async () => {
    const staffView = renderWith({});
    expect(
      screen.queryByRole("button", {
        name: "Keep for a legal reason",
        hidden: true,
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Place legal hold" }),
    ).not.toBeInTheDocument();
    staffView.clear();
    cleanup();
    const qc = renderWith({ isAdmin: true });
    open("Close");
    open("Keep for a legal reason");
    open("Place legal hold");
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    const [url, init] = mockPost.mock.calls[0] as [
      string,
      { method: string; body: string },
    ];
    expect(url).toBe("/api/support/cases/case_1");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({
      legalHold: true,
      expectedUpdatedAt: FRESH,
    });
    qc.clear();
  });

  it("shows each action as one line, its form only once its dialog is open", () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), {
      ...resolution,
      recipients: [{ id: "u_1", name: "Asha" }],
    });
    qc.setQueryData(supportKeys.workspace("case_1"), { updatedAt: FRESH });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <ul>
          <StaffCaseResolution caseId="case_1" payment={PAYMENT} />
        </ul>
      </QueryClientProvider>,
    );
    expect(container.querySelector("details")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByText("Not decided yet")).toBeVisible();
    expect(screen.getByText("Nobody has been asked")).toBeVisible();
    expect(screen.getByText("Not held from this case")).toBeVisible();
    expect(screen.queryByLabelText("What did you decide?")).toBeNull();
    expect(screen.queryByLabelText("Evidence request")).toBeNull();
    open("Ask for proof");
    expect(screen.getByLabelText("Evidence request")).toBeVisible();
    open("Close");
    open("Refund");
    expect(screen.getByLabelText("Amount (₹)")).toBeVisible();
    // Staff get the bounded flow, not the admin's link to refund on the payment.
    expect(
      screen.queryByRole("link", { name: "refund from the payment page" }),
    ).toBeNull();
    qc.clear();
  });

  it("gives an admin the link to refund on the payment beside the same flow", () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution
          caseId="case_1"
          payment={PAYMENT}
          refundHref="/dashboard/admin/payments/pay_1?refund=1"
        />
      </QueryClientProvider>,
    );
    open("Refund");
    expect(
      screen.getByRole("link", { name: "refund from the payment page" }),
    ).toHaveAttribute("href", "/dashboard/admin/payments/pay_1?refund=1");
    qc.clear();
  });

  it("names who paid on the refund, not who asked", () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution
          caseId="case_1"
          payment={PAYMENT}
          personName="Asha Verma"
        />
      </QueryClientProvider>,
    );
    open("Refund");
    expect(
      screen.getByRole("dialog", { name: "Refund Meera Iyer" }),
    ).toBeVisible();
    qc.clear();
  });

  it("does not say a payment that failed was paid", () => {
    const qc = client();
    qc.setQueryData(supportKeys.resolution("case_1"), resolution);
    render(
      <QueryClientProvider client={qc}>
        <StaffCaseResolution
          caseId="case_1"
          payment={{ ...PAYMENT, status: "FAILED" }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("₹1,800.00 payment failed")).toBeVisible();
    open("Refund");
    expect(screen.queryByText(/was paid\. A refund/)).toBeNull();
    expect(screen.getByText(/payment is failed, not paid/)).toBeVisible();
    qc.clear();
  });

  it("says the rule where the form would be on a decided case", () => {
    const qc = renderWith({ decisions: [decided] });
    expect(screen.queryByLabelText("What did you decide?")).toBeNull();
    expect(
      screen.getByText(
        "Only an admin can change a decided case, while its appeal window is open.",
      ),
    ).toBeVisible();
    qc.clear();
  });

  it("says why a problem record takes no decision", () => {
    const qc = renderWith({ caseKind: "PROBLEM" });
    expect(
      screen.getByText(
        "A problem record is resolved, not decided. Record decisions on its linked incidents.",
      ),
    ).toBeVisible();
    expect(screen.queryByLabelText("What did you decide?")).toBeNull();
    qc.clear();
  });
});

describe("rupeesToPaise", () => {
  it("converts exactly and refuses what it would have to round", () => {
    expect(rupeesToPaise("100.5")).toBe(10050);
    expect(rupeesToPaise(" 0 ")).toBe(0);
    expect(rupeesToPaise("100.005")).toBeNull();
    expect(rupeesToPaise("1e3")).toBeNull();
    expect(rupeesToPaise("")).toBeNull();
    expect(rupeesToPaise("-5")).toBeNull();
  });
});

/**
 * Refunds, as an admin works them: the ones left for a person with what each
 * needs, and the dialogs that send money or sessions back. Every body a dialog
 * sends is parsed by the route it is sent to.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  refusal,
  renderConsole,
  row,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";
import { TOP_UP_PRESET_BODY } from "../fixtures/top-up-preset";

import { RefundDoorDialog } from "@/components/dashboard/backoffice/money/RefundDoorDialog";
import { RefundsPage } from "@/components/dashboard/shared/RefundsPage";
import { POST as issue } from "@/app/api/admin/refunds/issue/route";
import { POST as credits } from "@/app/api/admin/refunds/credits/route";
import { POST as closeCredits } from "@/app/api/admin/refunds/credits/close/route";
import { POST as share } from "@/app/api/admin/refunds/unrecorded-share/route";
import { POST as closeShare } from "@/app/api/admin/refunds/unrecorded-share/close/route";
import { POST as liftHold } from "@/app/api/admin/earnings/top-up-hold/route";
import { POST as feeSent } from "@/app/api/admin/dispute-fee-credits/route";
import { POST as refundByBank } from "@/app/api/admin/refunds/by-bank/route";
import { POST as creditSent } from "@/app/api/admin/invoice-credits/route";
import { POST as settleReceivable } from "@/app/api/admin/gateway-receivables/route";
import { POST as deduction } from "@/app/api/admin/disputes/[disputeId]/deduction/route";

const PAY = "0199a1b2-0000-7000-8000-0000000000aa";
const ROW = "0199a1b2-0000-7000-8000-0000000000bb";
const ISSUE = "/api/admin/refunds/issue";

const payment = (amountPaise: number, over: object = {}) => ({
  id: PAY,
  amountPaise,
  currency: "INR",
  createdAt: "2026-12-01T04:30:00Z",
  user: { id: "u-1", name: "Priya Anderson", email: "p@example.test" },
  booking: { type: "CLASS", title: "System design" },
  appointment: { id: "a-1", appointmentType: "CLASS" },
  refunds: [],
  disputes: [],
  creditNotes: [],
  earnings: [
    { id: "e-1", expert: { name: "Rohan Kapoor", email: "r@example.test" } },
  ],
  refundReturnedTo: "BANK",
  digitalProductPurchase: null,
  ...over,
});

const open = async (
  props: Partial<Parameters<typeof RefundDoorDialog>[0]> = {},
  paid = payment(3_000_000),
  answer: unknown = {},
) => {
  serve({
    [`/api/admin/payments/${PAY}`]: paid,
    [`POST ${ISSUE}`]: answer,
  });
  renderConsole(
    <RefundDoorDialog
      door="issue"
      presetPaymentId={PAY}
      onClose={vi.fn()}
      {...props}
    />,
  );
  await screen.findByText(/paid on/);
  type("Reason", "the learner asked for it");
};

describe("the refund dialog", () => {
  it("says what was paid, who gets how much, by which way, whose pay it comes off and that it is final", async () => {
    await open();
    const shown = await dialog();
    expect(
      shown.getByText(
        /₹30,000 paid on 1 Dec 2026 for .*System design\. None of it has gone back\./,
      ),
    ).toBeInTheDocument();
    expect(shown.getByRole("note")).toHaveTextContent(
      "Once it’s sent, a refund can’t be undone.",
    );
    // Nothing is chosen for them.
    for (const option of shown.getAllByRole("radio"))
      expect(option).not.toBeChecked();
    expect(shown.getByRole("button", { name: "Refund" })).toBeDisabled();

    fireEvent.click(shown.getByLabelText(/Everything left, ₹30,000/));
    expect(shown.getByText("Priya Anderson gets")).toBeInTheDocument();
    expect(
      shown.getByText("the card, bank or UPI they paid with"),
    ).toBeInTheDocument();
    expect(
      shown.getByText(/share of Rohan Kapoor comes off their pay/),
    ).toBeInTheDocument();
  });

  it("asks for REFUND from ₹10,000, sends one request however often it is pressed, and says it is on its way", async () => {
    await open({ presetAmountRupees: "15000" });
    const send = screen.getByRole("button", { name: "Refund ₹15,000" });
    expect(send).toBeDisabled();
    type(/to confirm/, "REFUND");
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "The refund is on its way",
      }),
    );
    expect(sent()).toHaveLength(1);
    const { url, body } = sent()[0];
    expect(url).toBe(ISSUE);
    expect(bodyOf(issue).parse(body)).toMatchObject({
      paymentId: PAY,
      amountPaise: 1_500_000,
      confirm: "REFUND",
    });
  });

  it("names what the learner’s own payment gives back beside an organisation’s refund, for the amount typed", async () => {
    const asked = vi.fn();
    await open({}, payment(300_000, { paymentIntent: "org_wallet_1" }), {
      result: {},
    });
    serve({
      [`/api/admin/payments/${PAY}`]: payment(300_000),
      [ISSUE]: (url: URL) => {
        asked(Object.fromEntries(url.searchParams));
        return { memberRefundPaise: 30_000, memberCancelledPaise: 0 };
      },
    });
    fireEvent.click(screen.getByLabelText(/Another amount/));
    type("Amount in rupees", "1500");
    expect(
      await screen.findByText(
        /₹300\.00 the learner paid for a session past their programme's limit goes back to their card\./,
      ),
    ).toBeInTheDocument();
    expect(asked).toHaveBeenLastCalledWith({
      paymentId: PAY,
      amountPaise: "150000",
    });
  });

  it("takes a refund from the learner’s own payment where they pay the whole booking", async () => {
    const own = {
      amountPaise: 131_924,
      paymentIntent: "order_own",
      refunds: [],
      disputes: [],
      awaitsMember: false,
    };
    await open(
      {},
      payment(0, { paymentIntent: "org_invoice_1", memberPays: own }),
    );
    fireEvent.click(screen.getByLabelText(/Everything left, ₹1,319\.24/));
    expect(
      screen.getByText("the card, bank or UPI they paid with"),
    ).toBeInTheDocument();
    await confirm("Refund ₹1,319.24");
    await waitFor(() =>
      expect(bodyOf(issue).parse(sent()[0].body)).toMatchObject({
        paymentId: PAY,
      }),
    );
  });

  it("sends nothing while that learner has not paid", async () => {
    await open(
      {},
      payment(0, {
        paymentIntent: "org_invoice_1",
        memberPays: {
          amountPaise: 0,
          paymentIntent: "org_invoice_1",
          refunds: [],
          disputes: [],
          awaitsMember: true,
        },
      }),
    );
    fireEvent.click(screen.getByLabelText(/Everything left/));
    await confirm("Refund ₹0");
    expect(
      await screen.findByText(/has not paid their extra charge yet/),
    ).toBeInTheDocument();
    expect(sent()).toHaveLength(0);
  });

  it("forgets the typed REFUND when the amount changes, so a word only ever confirms what is sent", async () => {
    await open({ presetAmountRupees: "15000" });
    type(/to confirm/, "REFUND");
    type("Amount in rupees", "20000");
    expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Refund ₹20,000" }),
    ).toBeDisabled();
  });

  it("forgets it too when a percentage changes, though the most it can send stays the same", async () => {
    await open({ door: "override" });
    type("Percentage, 0 to 100", "40");
    type(/to confirm/, "REFUND");
    type("Percentage, 0 to 100", "100");
    expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
    type(/to confirm/, "REFUND");
    await confirm("Refund at 100%");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(issue).parse(sent()[0].body)).toMatchObject({
      tierOverridePct: 100,
      confirm: "REFUND",
    });
    expect(sent()[0].body).not.toHaveProperty("amountPaise");
  });

  it("refuses more than is left before anything is sent, and keeps one key while the inputs stay the same", async () => {
    await open(
      { presetAmountRupees: "100" },
      payment(50_000, {
        refunds: [{ amountPaise: 45_000, status: "SUCCEEDED" }],
      }),
      refusal("REFUND_QUOTE_CHANGED", "What is left on it has changed."),
    );
    await confirm("Refund ₹100");
    expect(
      await screen.findByText("At most ₹50 is left to give back."),
    ).toBeInTheDocument();
    expect(sent()).toHaveLength(0);

    type("Amount in rupees", "50");
    await confirm("Refund ₹50");
    // Refused: the reason shows in the dialog, which stays open.
    expect(
      await screen.findByText("What is left on it has changed."),
    ).toBeInTheDocument();
    await confirm("Refund ₹50");
    await waitFor(() => expect(sent()).toHaveLength(2));
    const [first, second] = sent().map((r) => r.body.idempotencyKey);
    expect(first).toBe(second);
    expect(toast).not.toHaveBeenCalled();
  });

  it("says a payment it cannot read is unknown, and sends no share of an unknown sum", async () => {
    serve({ [`POST ${ISSUE}`]: {} });
    renderConsole(
      <RefundDoorDialog
        door="override"
        presetPaymentId={PAY}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "could not be looked up",
    );
    type("Percentage, 0 to 100", "50");
    type("Reason", "agreed with them");
    await confirm("Refund at 50%");
    expect(
      await screen.findByText(
        "This payment could not be looked up. Try again.",
      ),
    ).toBeInTheDocument();
    expect(sent()).toHaveLength(0);
  });

  const plan = payment(600_000, {
    appointment: { id: "a-1", appointmentType: "MENTORSHIP" },
  });

  it("asks what an amount on a plan is for, chooses nothing, and sends the choice", async () => {
    await open({ presetAmountRupees: "500" }, plan);
    await confirm("Refund ₹500");
    expect(
      await screen.findByText("Say what this refund is for."),
    ).toBeInTheDocument();
    expect(sent()).toHaveLength(0);
    fireEvent.click(screen.getByLabelText(/Goodwill/));
    expect(screen.getByText(/^We do\. Nothing comes off/)).toBeInTheDocument();
    await confirm("Refund ₹500");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(issue).parse(sent()[0].body)).toMatchObject({
      amountPaise: 50_000,
      purpose: "GOODWILL",
    });
  });

  it("goodwill chosen for a plan is not the reason of the next payment looked up", async () => {
    const other = PAY.replace("aa", "cc");
    const call = {
      ...payment(300_000, { paymentIntent: "org_wallet_1" }),
      id: other,
    };
    const asked = vi.fn();
    serve({
      [`/api/admin/payments/${PAY}`]: plan,
      [`/api/admin/payments/${other}`]: call,
      [ISSUE]: (url: URL) => {
        asked(Object.fromEntries(url.searchParams));
        return { memberRefundPaise: 30_000, memberCancelledPaise: 0 };
      },
    });
    renderConsole(<RefundDoorDialog door="issue" onClose={vi.fn()} />);
    type("Payment number", PAY);
    fireEvent.click(screen.getByLabelText(/Another amount/));
    type("Amount in rupees", "1500");
    fireEvent.click(await screen.findByLabelText(/Goodwill/));
    type("Payment number", other);
    expect(await screen.findByText(/₹300\.00 the learner paid/)).toBeVisible();
    expect(asked).toHaveBeenLastCalledWith({
      paymentId: other,
      amountPaise: "150000",
    });
  });

  it("asks nothing for a class seat or a held top-up, and names no top-up on a full refund, which returns more than it", async () => {
    const topUp = `owed-already-held:${PAY}:k`;
    await open({ presetAmountRupees: "500", presetTopUpRef: topUp }, plan);
    expect(screen.queryByLabelText(/Goodwill/)).toBeNull();
    fireEvent.click(screen.getByLabelText(/Everything left/));
    await confirm("Refund ₹6,000");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).not.toHaveProperty("paysTopUp");
    expect(sent()[0].body).not.toHaveProperty("purpose");
  });

  it("gives a class seat's sessions back as credit, moving no money", async () => {
    serve({ "POST /api/admin/refunds/credits": {} });
    renderConsole(
      <RefundDoorDialog
        door="credits"
        presetPaymentId={PAY}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("note")).toHaveTextContent("no money moves");
    type("Sessions to give back", "1.5");
    type("Reason", "the host cancelled two");
    expect(screen.getByRole("button", { name: "Give it back" })).toBeDisabled();
    type("Sessions to give back", "2");
    await confirm("Give 2 sessions back");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(credits).parse(sent()[0].body)).toMatchObject({
      paymentId: PAY,
      sessions: 2,
    });
  });
});

const NEEDS = "/api/admin/refunds/needs-human";
const need = (kind: string, over: object = {}) => ({
  id: ROW,
  message: `About ${kind}`,
  createdAt: "2026-12-01T10:00:00.000Z",
  paymentId: PAY,
  kind,
  ...over,
});
const openNeeds = (items: unknown[], routes: object = {}) => {
  serve({
    [NEEDS]: { items },
    [`/api/admin/payments/${PAY}`]: payment(3_000_000),
    "/api/admin/refunds": {
      refunds: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      stats: { pendingCount: 0, failedCount: 0 },
    },
    ...routes,
  });
  renderConsole(<RefundsPage />, { path: "/money/refunds" });
};

describe("the refunds left for a person", () => {
  it("links a support refund to its case, with its record numbers apart from the words, and offers no refund by hand", async () => {
    openNeeds([
      need("support-recommendation", {
        message: "Support case SR-2026-0042: an approved refund failed.",
        details: "Plan sub_2 · refund rec_2",
        caseId: "case_1",
      }),
    ]);
    const item = await row(/SR-2026-0042/);
    expect(item.getByText("Plan sub_2 · refund rec_2")).toBeInTheDocument();
    expect(item.getByRole("link", { name: "Open the case" })).toHaveAttribute(
      "href",
      "/dashboard/admin/support/c_case_1",
    );
    expect(item.getByRole("link", { name: "See the payment" })).toHaveAttribute(
      "href",
      `/dashboard/admin/payments/${PAY}`,
    );
    expect(item.queryByRole("button")).toBeNull();
    expect(screen.getByText("Needs you")).toHaveTextContent("Needs you 1");
  });

  it("opens a held top-up's refund on its own amount, and the refund names the top-up it pays", async () => {
    openNeeds(
      [
        need("owed-already-held", {
          paymentId: TOP_UP_PRESET_BODY.paymentId,
          amountPaise: TOP_UP_PRESET_BODY.amountPaise,
          holdRef: TOP_UP_PRESET_BODY.paysTopUp,
          releasable: false,
        }),
      ],
      { [`POST ${ISSUE}`]: {} },
    );
    press("Refund it", await row(/About owed/));
    type("Reason", "the held session's top-up");
    await confirm("Refund ₹2,000");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(issue).parse(sent()[0].body)).toMatchObject(
      TOP_UP_PRESET_BODY,
    );
  });

  it("records what the bank took once, only on a dispute that waits for it", async () => {
    openNeeds(
      [
        need("dispute-awaiting-figure", { disputeRowId: "dsp_3" }),
        need("stuck-owed-refund", { id: "stuck" }),
      ],
      { "POST /api/admin/disputes/dsp_3/deduction": {} },
    );
    expect(
      (await row(/About dispute/)).queryByRole("button", { name: "Refund it" }),
    ).toBeNull();
    press("Say how much it took");
    type("Amount taken (₹)", "4000.50");
    type("Where you read it", "Razorpay, dispute page");
    type("Reason", "the bank's own figure");
    await confirm("Save the amount");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(deduction).parse(sent()[0].body)).toMatchObject({
      deductedAmountPaise: 400_050,
    });
  });

  it("closes money the bank took twice as returned or as our loss, and only where it is booked", async () => {
    openNeeds(
      [
        need("dispute-figure-mismatch", { receivableRef: "dsp-row-1" }),
        need("dispute-figure-mismatch", { id: "unbooked" }),
      ],
      { "POST /api/admin/gateway-receivables": {} },
    );
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "It came back" }),
      ).toHaveLength(1),
    );
    press("Give up on it");
    type("Reason", "Razorpay refused the claim");
    await confirm("Give up on it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(settleReceivable).parse(sent()[0].body)).toMatchObject({
      ref: "dsp-row-1",
      outcome: "WRITTEN_OFF",
    });
  });

  it("records the transfer of a returned bank fee with its reference and date, for an admin", async () => {
    openNeeds(
      [
        need("fee-credit", {
          paymentId: null,
          feeCredit: {
            rail: "EXPERT",
            payeeId: ROW,
            name: "Rohan Kapoor",
            amountPaise: 354_000,
          },
        }),
      ],
      { "POST /api/admin/dispute-fee-credits": {} },
    );
    await waitFor(() =>
      expect(screen.getByText("Rohan Kapoor")).toBeInTheDocument(),
    );
    press("I sent it");
    type("Bank reference (UTR)", "HDFC0001234567");
    type("Date you sent it", "2026-12-02");
    type("Reason", "sent from our bank account");
    await confirm("I sent ₹3,540.00");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(feeSent).parse(sent()[0].body)).toMatchObject({
      rail: "EXPERT",
      payeeId: ROW,
      amountPaise: 354_000,
      bankReference: "HDFC0001234567",
      sentOn: "2026-12-02",
    });
  });

  it("records the transfer of an organisation's unused credit through its own door", async () => {
    openNeeds(
      [
        need("org-credit", {
          paymentId: null,
          orgCredit: {
            organizationId: ROW,
            name: "Wipro",
            amountPaise: 680_000,
          },
        }),
      ],
      { "POST /api/admin/invoice-credits": {} },
    );
    await waitFor(() => expect(screen.getByText("Wipro")).toBeInTheDocument());
    press("I sent it");
    type("Bank reference (UTR)", "HDFC0001234567");
    type("Date you sent it", "2026-12-02");
    type("Reason", "sent from our bank account");
    await confirm("I sent ₹6,800.00");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(creditSent).parse(sent()[0].body)).toMatchObject({
      organizationId: ROW,
      amountPaise: 680_000,
      bankReference: "HDFC0001234567",
      sentOn: "2026-12-02",
    });
  });

  it("records a refund paid to the payer's own account, once they are said to have asked for it", async () => {
    openNeeds(
      [
        need("stuck-owed-refund", {
          byBank: {
            paymentId: PAY,
            name: "Priya Anderson",
            amountPaise: 100_000,
          },
        }),
      ],
      { "POST /api/admin/refunds/by-bank": {} },
    );
    await waitFor(() =>
      expect(screen.getByText("I sent it")).toBeInTheDocument(),
    );
    press("I sent it");
    type("Bank reference (UTR)", "HDFC0001234567");
    type("Date you sent it", "2026-12-02");
    type("Reason", "paid to the UPI ID they gave us");
    const box = await dialog();
    expect(
      box.getByRole("button", { name: "I sent ₹1,000.00" }),
    ).toBeDisabled();
    fireEvent.click(box.getByRole("checkbox"));
    await confirm("I sent ₹1,000.00");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(refundByBank).parse(sent()[0].body)).toMatchObject({
      paymentId: PAY,
      amountPaise: 100_000,
      bankReference: "HDFC0001234567",
      sentOn: "2026-12-02",
      payerAsked: true,
    });
  });

  it("offers no way to pay a refund that is still on its way at Razorpay", async () => {
    openNeeds([
      need("slow-refund", { details: "Payment pay_1, refund rfnd_1" }),
    ]);
    await waitFor(() =>
      expect(
        screen.getByText("Payment pay_1, refund rfnd_1"),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("I sent it")).toBeNull();
    expect(screen.queryByText("Refund it")).toBeNull();
  });

  it("lifts a paid top-up's hold, and closes a credit nobody is owed", async () => {
    openNeeds(
      [
        need("owed-already-held", { releasable: true, holdRef: "hold-1" }),
        need("credit", { id: "credit", creditPlan: true }),
      ],
      {
        "POST /api/admin/earnings/top-up-hold": {},
        "POST /api/admin/refunds/credits/close": {},
      },
    );
    press("Lift the hold", await row(/About owed/));
    type("Reason", "paid by hand");
    await confirm("Lift the hold");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    press("No credit is owed");
    type("Reason", "they came to all of them");
    await confirm("Close without credit");
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(bodyOf(liftHold).parse(sent()[0].body)).toMatchObject({
      correlationId: "hold-1",
    });
    expect(bodyOf(closeCredits).parse(sent()[1].body)).toMatchObject({
      paymentId: PAY,
    });
  });

  const owed = (share: object) =>
    need("seat-share-unrecorded", { sharePaise: 1_200_000, share });

  it("shows a share's figures as read at the click, presets nothing, and sends what the operator sized", async () => {
    let read = 0;
    openNeeds([], {
      [NEEDS]: () => ({
        items: [
          owed(
            read++ === 0
              ? {
                  refundedPaise: 200_000,
                  refundedSincePaise: 0,
                  balancePaise: 1_600_000,
                  capPaise: 1_200_000,
                }
              : {
                  refundedPaise: 300_000,
                  refundedSincePaise: 100_000,
                  balancePaise: 1_500_000,
                  capPaise: 1_100_000,
                },
          ),
        ],
      }),
      "POST /api/admin/refunds/unrecorded-share": refusal(
        "SHARE_CHANGED",
        "This payment has moved on. Read it again.",
      ),
    });
    press("Refund what is owed", await row(/About seat/));
    const shown = await dialog();
    expect(
      await shown.findByText("₹1,000 of it after this was noted"),
    ).toBeInTheDocument();
    expect(shown.getByText("Their share")).toBeInTheDocument();
    expect(shown.getByText("₹11,000")).toBeInTheDocument();
    expect(shown.getByLabelText("Amount still owed (₹)")).toHaveValue("");
    type("Amount still owed (₹)", "11000");
    type("Reason", "their share less what went");
    type(/to confirm/, "REFUND");
    await confirm(/^Refund ₹11,000/);
    expect(
      await screen.findByText("This payment has moved on. Read it again."),
    ).toBeInTheDocument();
    expect(bodyOf(share).parse(sent()[0].body)).toMatchObject({
      rowId: ROW,
      paymentId: PAY,
      amountPaise: 1_100_000,
      confirm: "REFUND",
    });
  });

  it("offers only that nothing is owed once later refunds cover the share", async () => {
    openNeeds(
      [
        owed({
          refundedPaise: 700_000,
          refundedSincePaise: 600_000,
          balancePaise: 100_000,
          capPaise: 0,
        }),
      ],
      { "POST /api/admin/refunds/unrecorded-share/close": {} },
    );
    const item = await row(/About seat/);
    expect(
      item.queryByRole("button", { name: "Refund what is owed" }),
    ).toBeNull();
    press("Nothing is owed", item);
    type("Reason", "covered by the later refund");
    await confirm("Close, nothing owed");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(closeShare).parse(sent()[0].body)).toMatchObject({
      rowId: ROW,
      paymentId: PAY,
    });
  });
});

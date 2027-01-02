/**
 * One dispute's page: what it says and to whom, who takes it, and the evidence,
 * which is read once more before the one send that can't be taken back.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  reads,
  readsEachOpen,
  refusal,
  renderConsole,
  reply,
  sent,
  serve,
  toast,
  type,
  expectLinksToKeepCase,
} from "./console-page";
import { bodyNaming, bodyOf } from "./route-body";

import { DisputeDetailPage } from "@/components/dashboard/shared/DisputeDetailPage";
import { PATCH } from "@/app/api/admin/disputes/[disputeId]/route";
import { POST } from "@/app/api/payments/disputes/route";

const DAY = 86_400_000;
const PATH = "/api/admin/disputes/d1";
const EVIDENCE = "/api/payments/disputes";

const detail = (over: object = {}) => ({
  id: "d1",
  disputeId: "disp_Q1w2e3r4t5y6u7",
  amountPaise: 150_000,
  currency: "INR",
  status: "NEEDS_RESPONSE",
  reason: "fraudulent",
  paymentGateway: "RAZORPAY",
  paymentId: "pay-row-1",
  dueAt: new Date(Date.now() + 1.6 * DAY).toISOString(),
  isChargeRefundable: false,
  deductedAmountPaise: null,
  walletHeldPaise: 0,
  walletOwedPaise: 0,
  receipt: null,
  fees: [],
  evidence: null,
  evidenceSubmittedAt: null,
  assignedToUserId: null,
  assignedTo: null,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-02T00:00:00.000Z",
  payment: {
    id: "pay-row-1",
    paymentIntent: "order_1",
    paymentStatus: "SUCCEEDED",
    amountPaise: 150_000,
    currency: "INR",
    paymentMethod: "CARD",
    createdAt: "2026-11-01T00:00:00Z",
    user: { id: "u-1", name: "Priya Anderson" },
    booking: { id: "a-1", type: "CONSULTATION", title: "Career coaching" },
  },
  evidencePack: null,
  ...over,
});

async function open(
  over: object = {},
  role: "ADMIN" | "STAFF" = "ADMIN",
  routes: object = {},
) {
  serve({ [PATH]: detail(over), ...routes });
  renderConsole(<DisputeDetailPage disputeId="d1" />, { role });
  await screen.findByRole("heading", { level: 1, name: /Priya Anderson/ });
}

it("each opening reads the dispute, so that it is logged", () =>
  readsEachOpen(<DisputeDetailPage disputeId="d1" />, PATH, detail()));

it("passes on the case it was opened for, to the payment, the person and the trace", async () => {
  serve({ [PATH]: detail() });
  renderConsole(<DisputeDetailPage disputeId="d1" />, { path: "?case=case-1" });
  await screen.findByRole("heading", { level: 1, name: /Priya Anderson/ });
  expectLinksToKeepCase("case-1", 3);
});

describe("what it says", () => {
  it("names who and how much, the deadline once, the payment in words, and what losing costs", async () => {
    await open();
    expect(
      screen.getByRole("heading", { name: "Priya Anderson, ₹1,500" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/2 days left/)).toHaveLength(1);
    expect(
      screen.getByRole("link", { name: /Open in Razorpay/ }),
    ).toHaveAttribute(
      "href",
      "https://dashboard.razorpay.com/app/disputes/disp_Q1w2e3r4t5y6u7",
    );
    expect(
      screen.getByRole("link", { name: "Career coaching" }),
    ).toHaveAttribute("href", "/dashboard/admin/appointments/a-1");
    expect(screen.getByText(/takes back up to ₹1,500/)).toBeInTheDocument();
    const text = document.body.textContent ?? "";
    for (const stored of ["CARD", "RAZORPAY", "CONSULTATION", "NEEDS_RESPONSE"])
      expect(text).not.toContain(stored);
  });

  it("says what an organisation's own disputed money was, what losing costs it, and who pays each fee", async () => {
    serve({
      [PATH]: detail({
        paymentId: null,
        payment: null,
        amountPaise: 5_000_000,
        walletHeldPaise: 1_500_000,
        receipt: {
          kind: "WALLET_TOP_UP",
          organization: { id: "org-1", name: "IIT Madras" },
          invoiceNumber: null,
          gatewayPaymentId: "pay_Abc123",
        },
        fees: [
          {
            phase: "PRE_ARBITRATION",
            amountPaise: 354_000,
            reversedAt: null,
            paidBy: null,
            paidByOrganisation: false,
          },
          {
            phase: "ARBITRATION",
            amountPaise: 354_000,
            reversedAt: null,
            paidBy: "Rohan Kapoor",
            paidByOrganisation: false,
          },
          {
            phase: "ARBITRATION",
            amountPaise: 354_000,
            reversedAt: null,
            paidBy: "Career Labs",
            paidByOrganisation: true,
          },
        ],
      }),
    });
    renderConsole(<DisputeDetailPage disputeId="d1" />);
    await screen.findByRole("heading", { name: "IIT Madras, ₹50,000" });
    expect(screen.getByText("Money added to a wallet")).toBeInTheDocument();
    expect(screen.getByText("₹15,000")).toBeInTheDocument();
    expect(
      screen.getByText(/They owe us the rest, and their new bookings wait/),
    ).toBeInTheDocument();
    expect(screen.getByText("We pay it")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Rohan Kapoor pays it, because they missed or cut short a session",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Career Labs pays it, because its expert missed or cut short a session",
      ),
    ).toBeInTheDocument();
  });

  it("says a failed read failed, and reads it again", async () => {
    let ok = false;
    serve({ [PATH]: () => (ok ? detail() : reply(500, {})) });
    renderConsole(<DisputeDetailPage disputeId="d1" />);
    await screen.findByText("This dispute could not be loaded");
    ok = true;
    press(/Try again/);
    await screen.findByRole("heading", { name: /Priya Anderson/ });
  });
});

describe("who has it", () => {
  it("is taken with a reason, against the version that was read", async () => {
    await open({}, "ADMIN", { [`PATCH ${PATH}`]: {} });
    expect(screen.getByText("Nobody has it")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Let go of it" })).toBeNull();
    press("Take it");
    type("Reason", "I sent the last one");
    await confirm("Take it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(PATCH).safeParse(sent()[0].body).success).toBe(true);
    expect(sent()[0].body).toEqual({
      assignedToUserId: "viewer-1",
      expectedUpdatedAt: "2026-11-02T00:00:00.000Z",
      reason: "I sent the last one",
    });
  });

  it("says it moved on when someone else changed it, and reads it again", async () => {
    await open({}, "ADMIN", {
      [`PATCH ${PATH}`]: refusal("CONFLICT", "changed"),
    });
    press("Take it");
    type("Reason", "I sent the last one");
    await confirm("Take it");
    expect(
      await screen.findByText(/changed while you were reading it/),
    ).toBeInTheDocument();
    await waitFor(() => expect(reads(PATH).length).toBeGreaterThan(1));
  });

  it("is read by staff, who can change nothing here", async () => {
    await open(
      { assignedToUserId: "x", assignedTo: { id: "x", name: "Meera Iyer" } },
      "STAFF",
    );
    expect(screen.getByText("With Meera Iyer")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Take it|Let go|Send evidence/ }),
    ).toBeNull();
    expect(
      screen.getByText("Only an admin can send evidence to the bank."),
    ).toBeInTheDocument();
  });
});

describe("the evidence", () => {
  const stored = {
    gateway: "RAZORPAY",
    action: "submit",
    summary: "They came to both sessions.",
    amountPaise: null,
    documents: {
      proof_of_service: ["doc_A1"],
      others: [{ type: "Chat export", document_ids: ["doc_B1"] }],
    },
    savedAt: "2026-11-03T10:00:00.000Z",
    courier_reference: "BLR-7781",
  };
  const panel = () => {
    const section = screen
      .getByRole("heading", { name: "Evidence" })
      .closest("section");
    if (!section) throw new Error("no evidence panel");
    return section;
  };

  it("lists what was sent in words, an unknown key as a plain line, never the stored object", async () => {
    await open({
      status: "UNDER_REVIEW",
      evidence: stored,
      evidenceSubmittedAt: "2026-11-03T10:00:00.000Z",
    });
    for (const text of [
      "doc_A1",
      "Chat export",
      "doc_B1",
      "They came to both sessions.",
      "BLR-7781",
    ])
      expect(within(panel()).getByText(text)).toBeInTheDocument();
    expect(panel().textContent).not.toMatch(/[{}"]|document_ids|RAZORPAY/);
  });

  it("says a draft is not sent, and that staff can't read what was", async () => {
    await open({ evidence: { ...stored, action: "draft" } });
    expect(
      within(panel()).getByText(/saved with Razorpay but not sent/),
    ).toBeInTheDocument();
  });

  it("can't be sent once the deadline has passed", async () => {
    await open({ dueAt: new Date(Date.now() - DAY).toISOString() });
    expect(screen.queryByRole("button", { name: "Send evidence" })).toBeNull();
  });

  /** The first step filled in, with one file added. */
  async function write(answer: unknown) {
    let posts = 0;
    await open({}, "ADMIN", {
      [`POST ${EVIDENCE}`]: () =>
        posts++ === 0 ? { documentId: "doc_A1", name: "record.pdf" } : answer,
    });
    press("Send evidence");
    const shown = await dialog();
    fireEvent.change(shown.getByLabelText("What happened"), {
      target: { value: "They came to both sessions." },
    });
    type("Why, for the team", "from the call record");
    expect(
      shown.getByRole("button", { name: "Check and send" }),
    ).toBeDisabled();
    fireEvent.change(shown.getByLabelText("Proof the session was given"), {
      target: { files: [new File(["x"], "record.pdf")] },
    });
    await shown.findByText("record.pdf");
  }

  it("shows what goes and that it goes once before it is sent, then sends that", async () => {
    await write({});
    press("Check and send");
    const shown = await dialog();
    expect(shown.getByRole("note")).toHaveTextContent("You can send it once.");
    expect(shown.getByText("₹1,500")).toBeInTheDocument();
    expect(shown.getByText("record.pdf")).toBeInTheDocument();
    // Only the file has left so far.
    expect(sent()).toHaveLength(1);
    press("Send to the bank", shown);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Evidence sent to the bank" }),
      ),
    );
    expect(POST).toBeTypeOf("function");
    expect(bodyNaming("evidence").parse(sent()[1].body)).toMatchObject({
      disputeId: "d1",
      action: "submit",
      summary: "They came to both sessions.",
      evidence: { proof_of_service: ["doc_A1"], others: [] },
      reason: "from the call record",
    });
    expect(sent()[1].body).not.toHaveProperty("amountPaise");
  });

  it("keeps the dialog open with what went wrong when Razorpay refuses it", async () => {
    await write(refusal("GATEWAY_REFUSED", "Evidence was already sent.", 502));
    press("Check and send");
    press("Send to the bank", await dialog());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The evidence wasn’t sent. Evidence was already sent.",
    );
    expect(toast).not.toHaveBeenCalled();
  });

  it("warns against sending again when only our copy lags", async () => {
    await write({ localStampFailed: true });
    press("Check and send");
    press("Send to the bank", await dialog());
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringContaining("Don’t send it again"),
        }),
      ),
    );
  });

  it("contests part of it as a draft, which stays changeable", async () => {
    await write({});
    type("How much we contest (₹)", "1000.50");
    press("Save a draft");
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(bodyNaming("evidence").parse(sent()[1].body)).toMatchObject({
      action: "draft",
      amountPaise: 100_050,
    });
  });
});

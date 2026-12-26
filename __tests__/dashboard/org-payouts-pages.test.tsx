/**
 * The organisation's Payouts pages: who is offered what, what each decision
 * sends, and that nothing promises money is moving when it isn't.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/organization/o1/payouts",
  useSearchParams: () => new URLSearchParams(mockSearch),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  toast,
  useToast: () => ({ toast }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));

import { PayoutPage } from "../../app/dashboard/organization/[orgId]/payouts/[payoutId]/PayoutPage";
import { PAYOUT_ACCOUNT_COOLING_OFF_MS } from "../../lib/payments/payouts/payout-requirements";
import { PayoutsPageClient } from "../../app/dashboard/organization/[orgId]/payouts/PayoutsPageClient";

const AT = "2026-12-05T06:00:00.000Z";
const FROM = "2026-11-30T18:30:00.000Z";
const ROW = {
  id: "op_1",
  status: "PENDING",
  amountPaise: 9_684_000,
  periodStart: FROM,
  periodEnd: "2026-12-31T18:30:00.000Z",
  createdAt: AT,
  processedAt: null,
  platformApprovalRequiredAt: null,
  platformHeldAt: null,
};
const ONE = {
  ...ROW,
  netPayoutPaise: 10_760_000,
  refundsPaise: 480_000,
  tdsAmountPaise: 1_076_000,
  clawbackRecoveredPaise: 0,
  bookings: 41,
  preparedBy: { name: "Ananya Rao", you: false },
  approvedBy: null,
  bank: { name: "HDFC Bank", last4: "4821" },
  accountChanged: false,
  failedBecause: null,
  approval: { how: "press" },
  needsFamiliarise: null,
  canCancel: true,
};
const READY = {
  amountPaise: 3_420_000,
  bookings: 9,
  from: AT,
  account: {
    name: "HDFC Bank",
    last4: "4821",
    status: "VERIFIED",
    stopped: false,
    waitsUntil: null,
  },
  paused: false,
};

let role = "OWNER";
let ready: object = READY;
let one: object = ONE;
let answer: object = {};
const sent: { url: string; method: string; body: unknown }[] = [];

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  role = "OWNER";
  ready = READY;
  one = ONE;
  answer = {};
  toast.mockClear();
  mockSearch = "";
  sent.length = 0;
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const path = url.replace("/api/organizations/o1", "").split("?")[0];
    if (init?.method && init.method !== "GET") {
      sent.push({
        url,
        method: init.method,
        body: JSON.parse(String(init.body)),
      });
      return Response.json(answer);
    }
    switch (path) {
      case "":
        return Response.json({
          organization: {
            id: "o1",
            name: "Academy",
            slug: "academy",
            status: "ACTIVE",
            canHost: true,
            canSponsor: true,
          },
          membership: { role, persona: null, status: "ACTIVE" },
        });
      case "/payouts/ready":
        return Response.json(ready);
      case "/payouts/op_1":
        return Response.json({ payout: one });
      case "/payouts":
        return Response.json({
          data: [{ ...ROW, _count: { earnings: 41 } }],
          pagination: { total: 1, limit: 20 },
          stats: {
            totalPaidPaise: 0,
            totalTdsPaise: 0,
            pendingPaise: 9_684_000,
            counts: { PENDING: 1, total: 1 },
          },
        });
      case "/payout-account":
        return Response.json({ payoutAccount: null });
      case "/expert-payout-routing":
        return Response.json({ data: [] });
      case "/rate-cards":
        return Response.json({
          data: [
            {
              id: "rc_1",
              planType: "WEBINAR",
              planId: null,
              platformBps: 1000,
              orgBps: 3000,
              expertBps: 6000,
              effectiveFrom: AT,
              effectiveTo: null,
            },
          ],
          standard: { platformBps: 1000, orgBps: 1000, expertBps: 8000 },
          scopedInUse: false,
        });
      case "/earnings":
        return Response.json({
          data: [],
          pagination: { total: 0, limit: 20 },
        });
      default:
        return Response.json({}, { status: 404 });
    }
  }) as unknown as typeof fetch;
});

const show = (ui: ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
const list = (live = true) =>
  show(<PayoutsPageClient orgId="o1" livePayoutsEnabled={live} />);
const payout = (live = true) =>
  show(<PayoutPage orgId="o1" payoutId="op_1" livePayoutsEnabled={live} />);
const press = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));

describe("preparing a payout", () => {
  it("says what it gathers and starts at the oldest booking that is ready", async () => {
    list();
    await press("Prepare a payout");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "It gathers ₹34,200 from 9 finished bookings.",
    );
    expect(dialog).toHaveTextContent(
      "Nothing is sent until someone approves it.",
    );
    await press("Prepare it");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      url: "/api/organizations/o1/payouts",
      method: "POST",
      body: { periodStart: AT, periodEnd: expect.any(String) },
    });
  });

  it.each([
    [{ account: null }, /needs somewhere to go/],
    [{ account: { ...READY.account, stopped: true } }, /Payouts are stopped/],
    [
      { account: { ...READY.account, status: "PENDING_VERIFICATION" } },
      /checking your bank account/,
    ],
    [
      { account: { ...READY.account, waitsUntil: AT } },
      /payouts to them start on/,
    ],
    [{ paused: true }, /paused payouts/],
  ])("offers no button that would be refused: %o", async (now, why) => {
    ready = { ...READY, ...now };
    list();
    expect(await screen.findByText(why)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Prepare a payout" }),
    ).toBeNull();
  });

  it("is not offered to a maintainer, who only reads payouts", async () => {
    role = "MAINTAINER";
    list();
    expect(await screen.findByText("1 to 31 December")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Prepare a payout" }),
    ).toBeNull();
  });
});

describe("deciding on a payout", () => {
  it("adds up to what reaches the bank", async () => {
    payout();
    expect(
      await screen.findByText("Your share of 41 bookings"),
    ).toBeInTheDocument();
    for (const amount of ["₹1,12,400", "−₹4,800", "−₹10,760"]) {
      expect(screen.getByText(amount)).toBeInTheDocument();
    }
  });

  it("approves with one press what someone else prepared", async () => {
    payout();
    await press("Approve ₹96,840");
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Ananya Rao prepared this payout. It goes to HDFC Bank, ending 4821.",
    );
    await press("Approve");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      url: "/api/organizations/o1/payouts/op_1",
      method: "PATCH",
      body: { status: "APPROVED" },
    });
  });

  it.each([
    [
      { why: "amount", recentPaise: 3_000_000 },
      "because you already have ₹30,000 approved, or paid in the last 30 days, and this takes it above ₹50,000.",
    ],
    [{ why: "amount", recentPaise: 0 }, "because it’s above ₹50,000."],
    [
      { why: "account-changed" },
      "because it was prepared within 7 days of a change of bank account.",
    ],
  ])(
    "says on the page and in the dialog why we check it too: %o",
    async (needsFamiliarise, why) => {
      one = { ...ONE, needsFamiliarise };
      payout();
      expect(
        await screen.findByText(/Once it’s approved here/),
      ).toHaveTextContent(why);
      await press("Approve ₹96,840");
      expect(await screen.findByRole("dialog")).toHaveTextContent(why);
    },
  );

  it("says which payouts we check once it waits for us", async () => {
    one = {
      ...ONE,
      platformApprovalRequiredAt: AT,
      approval: null,
    };
    payout();
    expect(
      await screen.findByText(
        /takes what you’re paid in 30 days above ₹50,000/,
      ),
    ).toBeInTheDocument();
  });

  it("says we’re checking it when another approval landed while the dialog was open", async () => {
    answer = { payout: { platformApprovalRequiredAt: AT } };
    payout();
    await press("Approve ₹96,840");
    await press("Approve");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "Approved. We’re checking it now",
      }),
    );
  });

  it("makes the only approver type the address, and sends what was typed", async () => {
    one = { ...ONE, approval: { how: "type-address" } };
    payout();
    await press("Approve ₹96,840");
    await screen.findByRole("dialog");
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "academy" },
    });
    await press("Approve");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toEqual({
      status: "APPROVED",
      confirmSelfApproval: "academy",
    });
  });

  it("names who can approve what the viewer prepared, and offers only Close", async () => {
    one = {
      ...ONE,
      approval: { how: "someone-else", names: ["Farah Khan", "Dev Malhotra"] },
    };
    payout();
    await press("Approve ₹96,840");
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Farah Khan or Dev Malhotra can approve it.",
    );
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(sent).toEqual([]);
  });

  it("cancels one that waits", async () => {
    payout();
    await press("Cancel it");
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Its 41 bookings go back to Ready, and join the next payout.",
    );
    await press("Cancel payout");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toEqual({ status: "CANCELLED" });
  });

  it("only cancels one whose bank account has changed since", async () => {
    one = { ...ONE, bank: null, accountChanged: true };
    payout();
    expect(
      await screen.findByText(/changed after this was prepared/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel it" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
  });

  it("offers nothing to someone who may only read", async () => {
    role = "MAINTAINER";
    one = { ...ONE, approval: null, canCancel: false };
    payout();
    expect(await screen.findByText("Waiting for approval")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel it" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
  });
});

describe("the bank account", () => {
  it("says before saving that payouts to it wait, and sends only what the bank needs", async () => {
    mockSearch = "tab=account";
    list();
    await press("Add a bank account");
    const form = await screen.findByRole("dialog");
    expect(form).toHaveTextContent(
      `start ${PAYOUT_ACCOUNT_COOLING_OFF_MS / 3_600_000} hours after you save them, even if you already use this account`,
    );
    const type = (label: string | RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type("Name on the account", "Nilgiri Academy");
    type("Account number", "123456789012");
    type("Account number again", "123456789013");
    type("Bank", "HDFC Bank");
    type("IFSC", "hdfc0001234");
    await press("Save account");
    expect(await screen.findByRole("alert")).toHaveTextContent("don’t match");
    expect(sent).toEqual([]);

    type("Account number again", "1234 5678 9012");
    await press("Save account");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      url: "/api/organizations/o1/payout-account",
      method: "PUT",
      body: {
        accountHolderName: "Nilgiri Academy",
        bankName: "HDFC Bank",
        accountNumber: "123456789012",
        ifscCode: "HDFC0001234",
      },
    });
  });

  it("is changed by an owner only", async () => {
    role = "BILLING_ADMIN";
    mockSearch = "tab=account";
    list();
    expect(await screen.findByText(/An owner adds/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add a bank account" }),
    ).toBeNull();
  });
});

describe("the shares", () => {
  const open = () => {
    mockSearch = "tab=shares";
    list();
  };

  it("offers one share for every booking while nothing else is used", async () => {
    open();
    await press("Change it");
    await screen.findByRole("dialog");
    expect(screen.queryByText("Webinars only")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    const type = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type("You %", "15");
    await press("Use these shares");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "They make 105% now.",
    );
    type("Familiarise %", "5");
    await press("Use these shares");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Familiarise’s share is at least 10%.",
    );
    expect(sent).toEqual([]);
    type("Familiarise %", "10");
    type("Expert %", "75");
    await press("Use these shares");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toEqual({
      platformBps: 1000,
      orgBps: 1500,
      expertBps: 7500,
      planType: null,
    });
  });

  it("shows no share for one kind of session, because none is in use", async () => {
    open();
    expect(
      await screen.findByText(/Familiarise 10%, Academy 10%, the expert 80%/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/one kind of session/)).toBeNull();
    expect(screen.queryByText("Webinars")).toBeNull();
  });
});

describe("while bank transfers are off", () => {
  it("approving says the money is kept, and never that it is sent next", async () => {
    payout(false);
    await press("Approve ₹96,840");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "It’s kept for you until we’re sending bank transfers.",
    );
  });

  it("an approved payout says it waits, not that it is on its way", async () => {
    one = { ...ONE, status: "PROCESSING", approval: null, canCancel: false };
    payout(false);
    expect(
      await screen.findByText(/aren’t sending bank transfers/),
    ).toBeInTheDocument();
    expect(screen.queryByText("On its way")).toBeNull();
  });
});

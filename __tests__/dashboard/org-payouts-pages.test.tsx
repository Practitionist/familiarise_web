/**
 * The organisation's Payouts pages: who is offered what, what each decision
 * sends, and that nothing promises money is moving when it isn't.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
  earlierAccount: false,
  utr: null,
  moneyWaiting: false,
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

const SHARE = {
  id: "rc_1",
  planType: "WEBINAR",
  planId: null,
  platformBps: 1000,
  orgBps: 3000,
  expertBps: 6000,
  effectiveFrom: AT,
  effectiveTo: null,
};

let role = "OWNER";
let ready: object = READY;
let one: object = ONE;
let answer: object = {};
let earningsStatus = 200;
let status = "PENDING";
let shares: object[] = [];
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
  earningsStatus = 200;
  status = "PENDING";
  shares = [SHARE];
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
          data: [{ ...ROW, status, _count: { earnings: 41 } }],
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
          data: shares,
          standard: { platformBps: 1000, orgBps: 1000, expertBps: 8000 },
        });
      case "/earnings":
        return Response.json(
          { data: [], pagination: { total: 0, limit: 20 } },
          { status: earningsStatus },
        );
      default:
        return Response.json({}, { status: 404 });
    }
  }) as unknown as typeof fetch;
});

/** As the app's own: an answer is kept, and not read again on return. */
const appClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 60_000, refetchOnMount: false },
    },
  });
const show = (ui: ReactNode, client = appClient()) =>
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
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
      { account: { ...READY.account, waitsUntil: "2099-01-01T06:00:00.000Z" } },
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
        /above ₹50,000, counting what is approved and not paid yet and what you were paid in the last 30 days/,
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

  it("says a payout that held practice bookings is not sent, and never that they join the next one", async () => {
    one = { ...ONE, status: "FAILED", failedBecause: "practice" };
    payout();
    expect(
      await screen.findByText(/Practice bookings aren't paid out\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/The money is safe/)).toBeNull();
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

  it("says a payout that landed in the earlier account counts as paid, with the bank’s reference", async () => {
    one = {
      ...ONE,
      status: "COMPLETED",
      bank: null,
      earlierAccount: true,
      utr: "UTR-77",
      approval: null,
      canCancel: false,
    };
    payout();
    expect(await screen.findByText(/It counts as paid\./)).toBeInTheDocument();
    expect(
      screen.getByText(
        "The bank account you had before · bank reference UTR-77",
      ),
    ).toBeInTheDocument();
  });

  it("names no bank reference for one that landed there while none has come", async () => {
    one = {
      ...ONE,
      status: "COMPLETED",
      bank: null,
      earlierAccount: true,
      approval: null,
      canCancel: false,
    };
    payout();
    expect(
      await screen.findByText(
        /It counts as paid\. Its bank reference hasn’t reached us yet/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/reference on this page/)).toBeNull();
  });

  it.each([
    [true, /join the next payout, to your current account/],
    [false, /Its bookings have moved on since/],
  ])(
    "says where the money of one sent back is, while it waits = %s",
    async (moneyWaiting, says) => {
      one = {
        ...ONE,
        status: "REVERSED",
        bank: null,
        earlierAccount: true,
        moneyWaiting,
        approval: null,
        canCancel: false,
      };
      payout();
      expect(await screen.findByText(says)).toBeInTheDocument();
      if (!moneyWaiting) {
        expect(screen.queryByText(/next payout/)).toBeNull();
      }
    },
  );

  it("says we’re checking a held one, and never to cancel what can’t be cancelled", async () => {
    one = {
      ...ONE,
      bank: null,
      accountChanged: true,
      platformHeldAt: AT,
      canCancel: false,
    };
    payout();
    expect(
      await screen.findByText("We’re checking this payout."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/prepare another/)).toBeNull();
  });

  it.each([404, 500])(
    "says when the bookings can’t be loaded (%i), on the page and before approving, and tries again",
    async (status) => {
      earningsStatus = status;
      payout();
      expect(
        await screen.findByText("We couldn’t load the bookings in this payout"),
      ).toBeInTheDocument();
      await press("Approve ₹96,840");
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent(
        "We couldn’t load the bookings in this payout, so you haven’t been able to check them.",
      );
      // Who may approve is the server's to say, so this only tells.
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
      earningsStatus = 200;
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Try again" }),
      );
      await waitFor(() =>
        expect(dialog).not.toHaveTextContent("couldn’t load the bookings"),
      );
    },
  );

  it("leaves nothing old for the list it goes back to", async () => {
    const client = appClient();
    const first = show(
      <PayoutsPageClient orgId="o1" livePayoutsEnabled />,
      client,
    );
    expect(await screen.findByText("41 bookings", { exact: false }));
    first.unmount();
    const second = show(
      <PayoutPage orgId="o1" payoutId="op_1" livePayoutsEnabled />,
      client,
    );
    await press("Approve ₹96,840");
    await press("Approve");
    await waitFor(() => expect(sent).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    second.unmount();
    status = "APPROVED";
    show(<PayoutsPageClient orgId="o1" livePayoutsEnabled />, client);
    expect(await screen.findByText("Approved")).toBeInTheDocument();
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

  it("offers one share for every booking, or for one kind of session", async () => {
    open();
    await press("Change it");
    await screen.findByRole("dialog");
    expect(screen.getByRole("combobox")).toHaveTextContent("Every booking");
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

  it("shows the share in use for one kind of session", async () => {
    open();
    expect(
      await screen.findByText(/Familiarise 10%, Academy 10%, the expert 80%/),
    ).toBeInTheDocument();
    expect(screen.getByText(/one kind of session/)).toBeInTheDocument();
    expect(screen.getByText("Webinars")).toBeInTheDocument();
  });
});

describe("when a moment passes while the page is open", () => {
  afterEach(() => vi.useRealTimers());
  const start = new Date("2027-01-12T10:00:00Z");
  const inAMinute = new Date(start.getTime() + 60_000).toISOString();
  const passes = () => act(() => vi.advanceTimersByTimeAsync(61_000));

  it("offers a payout once the wait after a bank change is over", async () => {
    vi.useFakeTimers({ now: start, shouldAdvanceTime: true });
    ready = {
      ...READY,
      account: { ...READY.account, waitsUntil: inAMinute },
    };
    list();
    expect(
      await screen.findByText("Your bank details were just added or changed."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Prepare a payout" }),
    ).toBeNull();
    await passes();
    expect(
      screen.getByRole("button", { name: "Prepare a payout" }),
    ).toBeEnabled();
    expect(screen.queryByText(/just added or changed/)).toBeNull();
  });

  it("puts planned shares in use when they start", async () => {
    vi.useFakeTimers({ now: start, shouldAdvanceTime: true });
    shares = [
      { ...SHARE, id: "rc_2", planType: null, effectiveTo: inAMinute },
      {
        ...SHARE,
        id: "rc_3",
        planType: null,
        orgBps: 2000,
        expertBps: 7000,
        effectiveFrom: inAMinute,
      },
    ];
    mockSearch = "tab=shares";
    list();
    expect(
      await screen.findByRole("img", { name: /Academy 30%, the expert 60%/ }),
    ).toBeInTheDocument();
    await passes();
    expect(
      screen.getByRole("img", { name: /Academy 20%, the expert 70%/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("Earlier shares")).toBeInTheDocument();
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

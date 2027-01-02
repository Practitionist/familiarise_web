/**
 * Payouts: the lists by who has to act, a payout's own page with why it waits,
 * and every decision on money going out. Each decision is checked for what it
 * tells the operator, what it sends (parsed by its route) and what a refusal
 * leaves on screen.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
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
  row,
  sent,
  serve,
  toast,
  type,
  expectLinksToKeepCase,
} from "./console-page";
import { bodyOf } from "./route-body";

import { PayoutPage } from "@/components/dashboard/backoffice/payouts/PayoutPage";
import { PayoutsPage } from "@/components/dashboard/backoffice/payouts/PayoutsPage";
import { PATCH as limitsRoute } from "@/app/api/admin/payout-controls/route";
import { POST as resumeAll } from "@/app/api/admin/payout-controls/resume/route";
import { POST as stopAll } from "@/app/api/admin/payout-controls/stop/route";
import { POST as pauseOne } from "@/app/api/admin/payout-controls/experts/[expertProfileId]/pause/route";
import { POST as resumeOne } from "@/app/api/admin/payout-controls/experts/[expertProfileId]/resume/route";
import { POST as approveOrg } from "@/app/api/admin/org-payouts/[id]/approve/route";
import { POST as holdOrg } from "@/app/api/admin/org-payouts/[id]/hold/route";
import { POST as releaseOrg } from "@/app/api/admin/org-payouts/[id]/release/route";
import { POST as resolveOrg } from "@/app/api/admin/org-payouts/[id]/resolve/route";
import { POST as nameCheck } from "@/app/api/admin/payout-accounts/name-checks/route";
import { POST as readWait } from "@/app/api/admin/payout-accounts/validation-waits/route";
import { POST as unfreeze } from "@/app/api/admin/payout-accounts/unfreeze/route";
import { POST as skipLimit } from "@/app/api/admin/payout-controls/payouts/[payoutId]/bypass-daily-caps/route";
import { POST as decide } from "@/app/api/admin/payouts/[id]/route";

const LIST = "/api/admin/payouts";
const ORGS = "/api/admin/org-payouts";
const CONTROLS = "/api/admin/payout-controls";
const NAMES = "/api/admin/payout-accounts/name-checks";
const FROZEN = "/api/admin/payout-accounts/unfreeze";
const WAITS = "/api/admin/payout-accounts/validation-waits";
const ID = "0199a1b2-0000-7000-8000-0000000000e1";
const VERSION = "a".repeat(64);

const place = {
  status: "PENDING",
  gatewayStatus: null,
  gatewayUtr: null,
  earlierAccount: false,
  moneyWaiting: false,
  sendStartedAt: null,
  needsReconciliationAt: null,
};
const payout = (over: object = {}) => ({
  id: ID,
  expertProfileId: "cp-1",
  expertUserId: "u-2",
  expertName: "Rohan Kapoor",
  expertEmail: "rohan@example.test",
  expertPausedAt: null,
  amountPaise: 940_000,
  currency: "INR",
  method: "BANK_TRANSFER",
  provider: "RAZORPAY",
  isInstant: false,
  earningsCount: 2,
  holdGates: ["FIRST_PAYOUT", "ABOVE_AUTO_LIMIT"],
  approvedAt: null,
  processedAt: null,
  failureReason: null,
  createdAt: "2026-12-01T04:30:00.000Z",
  mustPayByAt: null,
  ...place,
  ...over,
});
const org = (over: object = {}) => ({
  id: ID,
  organizationId: "org-1",
  organization: { name: "Wipro", slug: "wipro" },
  amountPaise: 5_880_000,
  currency: "INR",
  periodStart: "2026-11-01T00:00:00Z",
  periodEnd: "2026-11-30T00:00:00Z",
  createdAt: "2026-12-01T04:30:00.000Z",
  platformApprovalRequiredAt: "2026-12-02T04:30:00.000Z",
  platformReview: { why: "amount", recentPaise: 5_000_000 },
  platformHeldAt: null,
  failureReason: null,
  createdByUser: null,
  orgApprovedByUser: { id: "o-1", name: "Olivia Brown", email: null },
  approvedByUser: null,
  ...place,
  ...over,
});
const paged = (rows: object[]) => ({
  payouts: rows,
  pagination: { total: rows.length, limit: 20, offset: 0, hasMore: false },
});
const account = (over: object = {}) => ({
  id: ID,
  userId: "u-2",
  expertName: "Rohan Kapoor",
  bankName: "HDFC Bank",
  accountNumberLast4: "4417",
  upiId: null,
  bankRegisteredName: "R KAPOOR",
  panHolderName: "ROHAN KAPOOR",
  panConfirmed: true,
  nameMatchScore: 71,
  nameCheck: "NEEDS_REVIEW",
  nameDecidedAt: null,
  nameDecisionReason: null,
  isDefault: true,
  provenClose: false,
  rupeeProven: false,
  documents: [],
  evidenceVersion: VERSION,
  ...over,
});
const controls = (over: object = {}) => ({
  controls: {
    payoutsStopped: false,
    autoApproveLimitPaise: 0,
    perPayoutCapPaise: null,
    platformDailyCapPaise: 50_000_000,
    expertDailyCapPaise: 10_000_000,
    ...over,
  },
  today: { sentPaise: 1_200_000 },
  onTheirWay: { count: 2, totalPaise: 1_500_000 },
  pausedExperts: [
    {
      expertProfileId: "cp-9",
      userId: "u-9",
      name: "Vikram Shah",
      pausedAt: "2026-12-01T04:30:00.000Z",
      pausedBy: "Ira Sen",
      reason: "checking a report",
    },
  ],
});

/** The whole page with nothing in it, over which a test puts what it needs. */
function openTab(
  tab: string,
  routes: object = {},
  { live = true, role = "ADMIN" as const, query = "" } = {},
) {
  serve({
    "/api/admin/nav-counts": { counts: { payouts: 1 } },
    [LIST]: (url: URL) =>
      paged(url.searchParams.has("needsReconciliation") ? [] : [payout()]),
    [ORGS]: (url: URL) => ({
      ...paged(url.searchParams.has("needsReconciliation") ? [] : [org()]),
      organization: null,
    }),
    [NAMES]: { total: 1, waiting: 1, accounts: [account()] },
    [FROZEN]: { payees: [] },
    [WAITS]: { total: 0, waits: [] },
    [CONTROLS]: controls(),
    ...routes,
  });
  renderConsole(<PayoutsPage livePayoutsEnabled={live} />, {
    path: `?tab=${tab}${query}`,
    role,
  });
}
const queryOf = (path: string) =>
  reads(path)
    .map((url) => Object.fromEntries(url.searchParams))
    .find((q) => !q.needsReconciliation && q.limit !== "1");
/** The reason box of a dialog that also asks for a word. */
const reasonBox = async (label: RegExp | string, text: string) =>
  fireEvent.change((await dialog()).getByLabelText(label), {
    target: { value: text },
  });

describe("payouts to experts", () => {
  it("opens on the ones waiting for a yes, each with why it waits and a link to its page", async () => {
    openTab("payouts");
    const item = await row("Rohan Kapoor");
    expect(queryOf(LIST)).toEqual({
      group: "awaiting",
      limit: "20",
      offset: "0",
    });
    expect(screen.getByText("Waiting for your approval")).toBeInTheDocument();
    expect(
      item.getByText(
        "First payout to them · Above the amount that goes by itself",
      ),
    ).toBeInTheDocument();
    expect(item.getByRole("link")).toHaveAttribute(
      "href",
      `/dashboard/admin/payouts/${ID}`,
    );
  });

  it("sends what the address holds, and every status for all", async () => {
    openTab(
      "payouts",
      {},
      {
        query: "&status=all&kind=instant&q=UTR9&from=2026-12-09&to=2026-12-09",
      },
    );
    await row("Rohan Kapoor");
    expect(queryOf(LIST)).toEqual({
      kind: "INSTANT",
      search: "UTR9",
      from: "2026-12-09",
      to: "2026-12-09",
      limit: "20",
      offset: "0",
    });
  });

  it("gives staff the list alone: no tabs, no decision, no other read", async () => {
    openTab("limits", {}, { role: "STAFF" as "ADMIN" });
    await row("Rohan Kapoor");
    expect(screen.getByText("Waiting for an admin")).toBeInTheDocument();
    expect(screen.queryByRole("tab")).toBeNull();
    for (const path of [ORGS, NAMES, FROZEN, CONTROLS])
      expect(reads(path)).toHaveLength(0);
  });
});

const PAGE = `${LIST}/${ID}`;
const detail = (over: object = {}) => ({
  id: ID,
  amountPaise: 1_840_000,
  recoveredPaise: 0,
  tdsPaise: 0,
  tdsCreditPaise: 0,
  sentPaise: null,
  isInstant: false,
  holdGates: ["ABOVE_AUTO_LIMIT"],
  autoApproveLimitPaise: 0,
  perPayoutCapPaise: null,
  payoutsStopped: false,
  dailyCaps: [],
  dailyCapBypassedAt: null,
  dailyCapBypassedBy: null,
  mustPayByAt: null,
  createdAt: "2026-12-01T04:30:00.000Z",
  approvedAt: null,
  approvedBy: null,
  processedAt: null,
  failedAt: null,
  failureReason: null,
  gatewayPayoutId: null,
  account: {
    bankName: "HDFC Bank",
    last4: "4417",
    upiId: null,
    isCurrent: true,
    changedAt: null,
    frozenAt: null,
  },
  names: { atBank: "R KAPOOR", onPan: "ROHAN KAPOOR" },
  expert: {
    profileId: "cp-1",
    userId: "u-2",
    name: "Rohan Kapoor",
    email: null,
    pausedAt: null,
    paidBefore: 0,
    largestBeforePaise: null,
  },
  earnings: [
    {
      id: "e-1",
      paymentId: "p-1",
      paidAt: "2026-11-01T00:00:00Z",
      buyer: "Priya Anderson",
      booking: { id: "a-1", type: "WEBINAR", title: "Money basics" },
      productTitle: null,
      netPaise: 900_000,
    },
    {
      id: "e-2",
      paymentId: "p-2",
      paidAt: "2026-11-01T00:00:00Z",
      buyer: "Sana Qureshi",
      booking: { id: "a-1", type: "WEBINAR", title: "Money basics" },
      productTitle: null,
      netPaise: 940_000,
    },
  ],
  earningsTotal: 2,
  ...place,
  ...over,
});
async function openPayout(
  over: object = {},
  routes: object = {},
  { live = true, role = "ADMIN" as "ADMIN" | "STAFF" } = {},
) {
  serve({ [PAGE]: detail(over), ...routes });
  renderConsole(<PayoutPage payoutId={ID} livePayoutsEnabled={live} />, {
    role,
  });
  await screen.findByRole("heading", { level: 1, name: /Rohan Kapoor/ });
}

const FROZEN_ACCOUNT = {
  bankName: "HDFC Bank",
  last4: "4417",
  upiId: null,
  isCurrent: true,
  changedAt: null,
  frozenAt: "2026-12-02T04:30:00.000Z",
};

it("each opening reads the payout, so that it is logged", () =>
  readsEachOpen(
    <PayoutPage payoutId={ID} livePayoutsEnabled />,
    PAGE,
    detail(),
  ));

it("one payout passes on the case it was opened for, to the person and to what was paid", async () => {
  serve({
    [PAGE]: detail({
      earnings: [{ ...detail().earnings[0], booking: null }],
      earningsTotal: 1,
    }),
  });
  renderConsole(<PayoutPage payoutId={ID} livePayoutsEnabled />, {
    path: "?case=case-1",
  });
  await screen.findByRole("heading", { level: 1, name: /Rohan Kapoor/ });
  expectLinksToKeepCase("case-1", 2);
});

describe("one payout", () => {
  it("says why it waits, what is in it by booking, and that tax comes later", async () => {
    await openPayout({ recoveredPaise: 100_000 });
    expect(
      screen.getByText("Above the amount that goes by itself"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Today that limit is ₹0, so every payout waits."),
    ).toBeInTheDocument();
    // Two seats of one webinar are one line.
    const line = await row("Money basics");
    expect(line.getByText("Webinar · 2 payments")).toBeInTheDocument();
    expect(line.getByText("₹18,400")).toBeInTheDocument();
    expect(
      (await row(/Before tax, which is worked out/)).getByText("₹17,400"),
    ).toBeInTheDocument();
  });

  it.each([
    [{ gatewayStatus: null, sendStartedAt: null }, "Being sent"],
    [
      { gatewayStatus: null, sendStartedAt: "2026-12-02T04:30:00.000Z" },
      "Asked for, not confirmed",
    ],
    [
      {
        gatewayStatus: "PROCESSING",
        sendStartedAt: "2026-12-02T04:30:00.000Z",
      },
      "With the bank",
    ],
    [
      {
        gatewayStatus: null,
        sendStartedAt: "2026-12-02T04:30:00.000Z",
        needsReconciliationAt: "2026-12-03T04:30:00.000Z",
      },
      "No clear answer",
    ],
  ])("claims no more than the record proves: %o", async (over, label) => {
    await openPayout({ status: "PROCESSING", ...over });
    expect(screen.getByText(label)).toBeInTheDocument();
    if (label !== "With the bank")
      expect(screen.queryByText("With the bank")).toBeNull();
  });

  it("lets staff read it and decide nothing", async () => {
    await openPayout({ names: null }, {}, { role: "STAFF" });
    expect(
      screen.queryByRole("button", { name: /Approve|Reject|Pause/ }),
    ).toBeNull();
    expect(screen.queryByText("Name at the bank")).toBeNull();
    expect(screen.getByText(/Only an admin can approve/)).toBeInTheDocument();
  });

  it.each([
    [true, /next payout run/, /switched on yet/],
    [false, /aren.t switched on yet/, /next payout run/],
  ])(
    "approves with APPROVE typed, and says when it goes (live: %s)",
    async (live, says, never) => {
      await openPayout({}, { [`POST ${PAGE}`]: {} }, { live });
      press("Approve");
      const shown = await dialog();
      const note = shown.getByRole("note");
      expect(note).toHaveTextContent(says);
      expect(note).not.toHaveTextContent(never);
      expect(shown.getByText(/HDFC Bank/)).toBeInTheDocument();
      await reasonBox("Why", "called them, it is their account");
      expect(
        shown.getByRole("button", { name: "Approve ₹18,400" }),
      ).toBeDisabled();
      type(/to confirm/, "APPROVE");
      await confirm("Approve ₹18,400");
      await waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0]).toMatchObject({ method: "POST", url: PAGE });
      expect(bodyOf(decide).parse(sent()[0].body)).toMatchObject({
        action: "approve",
        confirm: "APPROVE",
      });
    },
  );

  it("says a payout in the account they had before is paid and never sent again", async () => {
    await openPayout({
      status: "COMPLETED",
      processedAt: "2026-12-02T04:30:00.000Z",
      gatewayUtr: "UTR-77",
      account: { ...detail().account, isCurrent: false },
    });
    expect(
      screen.getByText(/It counts as paid.*never pay it again/),
    ).toBeInTheDocument();
    expect(screen.getByText(/bank reference UTR-77/)).toBeInTheDocument();
  });

  it.each([
    [
      { status: "COMPLETED", processedAt: "2026-12-02T04:30:00.000Z" },
      /never pay it again\. No bank reference has reached us yet/,
      /give them the bank reference/,
    ],
    [
      { status: "REVERSED", moneyWaiting: true },
      /The money joins their next weekly payout/,
      /moved on/,
    ],
    [
      { status: "REVERSED", moneyWaiting: false },
      /The money has moved on since/,
      /next weekly payout/,
    ],
  ])(
    "says of the account they had before only what is true now: %o",
    async (over, says, never) => {
      await openPayout({
        ...over,
        account: { ...detail().account, isCurrent: false },
      });
      expect(screen.getByText(says)).toBeInTheDocument();
      expect(screen.queryByText(never)).toBeNull();
    },
  );

  it("keeps the dialog and reads the payout again when it was decided meanwhile", async () => {
    await openPayout(
      {},
      { [`POST ${PAGE}`]: refusal("CONFLICT", "It is no longer waiting.") },
    );
    press("Reject");
    await reasonBox(/Rohan Kapoor gets this in an email/, "wrong account");
    await confirm("Reject");
    expect(
      await screen.findByText("It is no longer waiting."),
    ).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    await waitFor(() => expect(reads(PAGE)).toHaveLength(2));
    expect(bodyOf(decide).parse(sent()[0].body)).toMatchObject({
      action: "reject",
      reason: "wrong account",
    });
  });

  describe("held by the day's limit", () => {
    const held = {
      status: "APPROVED",
      approvedAt: "2026-12-02T04:30:00.000Z",
      dailyCaps: [
        {
          cap: "EXPERT_DAILY_CAP",
          limitPaise: 1_000_000,
          sentTodayPaise: 0,
        },
        {
          cap: "PLATFORM_DAILY_CAP",
          limitPaise: 2_500_000,
          sentTodayPaise: 1_200_000,
        },
      ],
    };
    const DOOR = `${CONTROLS}/payouts/${ID}/bypass-daily-caps`;

    it("says each limit, what went out today and if it could ever go by itself; an admin lets it go with a reason", async () => {
      await openPayout(held, { [`POST ${DOOR}`]: {} });
      expect(
        screen.getByText(/The limit is ₹10,000\..*never goes by itself/),
      ).toBeInTheDocument();
      expect(
        screen.getByText("The limit is ₹25,000. ₹12,000 has gone out today."),
      ).toBeInTheDocument();
      press("Let it go over the limit");
      const shown = await dialog();
      expect(shown.getByText("₹25,000")).toBeInTheDocument();
      expect(shown.getByText("With an hourly payout run")).toBeInTheDocument();
      expect(shown.getByRole("button", { name: "Let it go" })).toBeDisabled();
      type("Why", "one large session, checked");
      await confirm("Let it go");
      await waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0]).toMatchObject({ method: "POST", url: DOOR });
      expect(bodyOf(skipLimit).safeParse(sent()[0].body).success).toBe(true);
    });

    it("one a whole day has room for waits for such a day", async () => {
      await openPayout({ ...held, dailyCaps: [held.dailyCaps[1]] });
      expect(
        screen.getByText(/It waits for a day with enough room\./),
      ).toBeInTheDocument();
    });

    it.each([
      [{ payoutsStopped: true }, "payouts start again"],
      [{ account: FROZEN_ACCOUNT }, "their bank account is unfrozen"],
      [
        { payoutsStopped: true, account: FROZEN_ACCOUNT },
        "payouts start again and their bank account is unfrozen",
      ],
    ])("names what still holds it: %o", async (over, first) => {
      await openPayout({ ...held, ...over });
      press("Let it go over the limit");
      expect(
        (await dialog()).getByText(`With an hourly payout run after ${first}`),
      ).toBeInTheDocument();
    });

    it("is offered to no staff member, nor once an admin let it go", async () => {
      await openPayout(held, {}, { role: "STAFF" });
      expect(screen.getByText(/Only an admin can let a payout/)).toBeVisible();
      expect(screen.queryByRole("button", { name: /Let it go/ })).toBeNull();
    });

    it("says who let it go", async () => {
      await openPayout({
        ...held,
        dailyCaps: [],
        dailyCapBypassedAt: "2026-12-03T04:30:00.000Z",
        dailyCapBypassedBy: "Ira Sen",
      });
      expect(
        screen.getByText("Ira Sen let it go over the day’s limit"),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Let it go/ })).toBeNull();
    });
  });

  it("pauses the expert, saying what a pause can't call back", async () => {
    await openPayout(
      {},
      {
        [`POST ${CONTROLS}/experts/cp-1/pause`]: {
          onTheirWay: { notice: "One is already with the bank." },
        },
      },
    );
    press("Pause payouts");
    expect(
      (await dialog()).getByText(/can’t be called back/),
    ).toBeInTheDocument();
    await reasonBox("Why", "checking a report");
    await confirm("Pause payouts");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title:
          "Payouts to Rohan Kapoor are paused. One is already with the bank.",
      }),
    );
    expect(bodyOf(pauseOne).safeParse(sent()[0].body).success).toBe(true);
  });
});

describe("a payout that got no answer", () => {
  const stuck = {
    status: "PROCESSING",
    sendStartedAt: "2026-12-02T04:30:00.000Z",
    needsReconciliationAt: "2026-12-03T04:30:00.000Z",
  };
  const stuckIn = (rows: object[]) => (url: URL) => ({
    ...paged(url.searchParams.has("needsReconciliation") ? rows : []),
    organization: null,
  });

  it("is linked by the number Razorpay gives, which is checked before it is sent", async () => {
    openTab("payouts", {
      [LIST]: stuckIn([payout(stuck)]),
      [`POST ${PAGE}`]: {},
    });
    press("Sort it out", await row(/Rohan Kapoor, ₹9,400/));
    const shown = await dialog();
    // Neither answer is chosen for them.
    for (const option of shown.getAllByRole("radio"))
      expect(option).not.toBeChecked();
    fireEvent.click(shown.getByLabelText(/It was paid, or is on its way/));
    await reasonBox(/What you found, and where/, "seen in Razorpay");
    type("Payout number from Razorpay", "UTR123");
    expect(
      shown.getByRole("button", { name: "Link this payment" }),
    ).toBeDisabled();
    type("Payout number from Razorpay", "pout_Q1w2e3r4");
    await confirm("Link this payment");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(decide).parse(sent()[0].body)).toMatchObject({
      action: "resolve-paid",
      gatewayPayoutId: "pout_Q1w2e3r4",
    });
    // Linked is not paid: only Razorpay's word makes it paid.
    expect(toast).toHaveBeenCalledWith({
      title: "Linked. It shows as paid once Razorpay confirms it",
    });
  });

  it("warns that a wrong 'not paid' pays twice, and shows Razorpay's own answer when it differs", async () => {
    openTab("organisations", {
      [ORGS]: stuckIn([org(stuck)]),
      [`POST ${ORGS}/${ID}/resolve`]: refusal(
        "GATEWAY_DISAGREES",
        "Razorpay says it is on its way.",
      ),
    });
    press("Sort it out", await row(/Wipro, ₹58,800/));
    const shown = await dialog();
    expect(shown.queryByRole("note")).toBeNull();
    fireEvent.click(shown.getByLabelText(/It was never sent, or it failed/));
    expect(shown.getByRole("note")).toHaveTextContent(/paid twice/);
    await reasonBox(/Wipro gets this in an email/, "not in Razorpay at all");
    await confirm("It wasn’t paid");
    expect(
      await screen.findByText("Razorpay says it is on its way."),
    ).toBeInTheDocument();
    expect(bodyOf(resolveOrg).parse(sent()[0].body)).toMatchObject({
      outcome: "not-paid",
    });
  });
});

describe("payouts to organisations", () => {
  it("opens on the ones only we can let go, and says why each needs us now", async () => {
    openTab("organisations");
    const item = await row("Wipro");
    expect(queryOf(ORGS)).toEqual({
      waitingFor: "us",
      limit: "20",
      offset: "0",
    });
    expect(
      item.getByText(
        /With ₹50,000 in their other payouts, it takes them above ₹50,000\./,
      ),
    ).toBeInTheDocument();
    expect(
      item.getByText(/approved by Olivia Brown for the organisation/),
    ).toBeInTheDocument();
    // Unpaid money counts at any age; only what was paid stops counting.
    expect(
      screen.getByText(
        /above ₹50,000, counting approved payouts not paid yet and those paid in the last 30 days/,
      ),
    ).toBeInTheDocument();
  });

  it.each([
    [
      { why: "account-changed" },
      /within \d+ days of a change to their bank account/,
    ],
    [null, /Neither rule applies to it any more/],
  ])("gives the reason %o", async (platformReview, says) => {
    openTab("organisations", {
      [ORGS]: (url: URL) => ({
        ...paged(
          url.searchParams.has("needsReconciliation")
            ? []
            : [org({ platformReview })],
        ),
        organization: null,
      }),
    });
    expect((await row("Wipro")).getByText(says)).toBeInTheDocument();
  });

  it.each([
    [
      { status: "COMPLETED", gatewayUtr: "UTR-77" },
      /counts as paid: give them the bank reference, and never pay it again/,
    ],
    [
      { status: "COMPLETED" },
      /counts as paid: never pay it again\. No bank reference has reached us yet/,
    ],
    [{ status: "PROCESSING" }, /It goes to the bank account they had before/],
    [
      { status: "REVERSED", moneyWaiting: true },
      /The money joins their next payout, to their current account/,
    ],
    [{ status: "REVERSED" }, /The money has moved on since/],
  ])(
    "says of a payout to the account they had before only what is true now: %o",
    async (over, says) => {
      openTab("organisations", {
        [ORGS]: (url: URL) => ({
          ...paged(
            url.searchParams.has("needsReconciliation")
              ? []
              : [org({ earlierAccount: true, ...over })],
          ),
          organization: null,
        }),
      });
      expect((await row("Wipro")).getByText(says)).toBeInTheDocument();
    },
  );

  it("gives our yes with APPROVE typed, and shows who the rule refuses", async () => {
    openTab("organisations", {
      [`POST ${ORGS}/${ID}/approve`]: refusal(
        "FORBIDDEN",
        "You approved this for the organisation.",
        403,
      ),
    });
    press("Approve", await row("Wipro"));
    const shown = await dialog();
    expect(
      shown.getByText(/You can’t if you approved it for them/),
    ).toBeInTheDocument();
    await reasonBox("Why", "matches their invoices");
    type(/to confirm/, "APPROVE");
    await confirm("Approve ₹58,800");
    expect(
      await screen.findByText("You approved this for the organisation."),
    ).toBeInTheDocument();
    expect(bodyOf(approveOrg).parse(sent()[0].body)).toMatchObject({
      confirm: "APPROVE",
    });
  });

  it("holds one that is not sent, and lets a held one go", async () => {
    let held = false;
    openTab("organisations", {
      [ORGS]: (url: URL) => ({
        ...paged(
          url.searchParams.has("needsReconciliation")
            ? []
            : [org({ platformHeldAt: held ? "2026-12-03T00:00:00Z" : null })],
        ),
        organization: null,
      }),
      [`POST ${ORGS}/${ID}/hold`]: () => {
        held = true;
        return {};
      },
      [`POST ${ORGS}/${ID}/release`]: {},
    });
    press("Hold", await row("Wipro"));
    await reasonBox("Why", "asking them first");
    await confirm("Hold it");
    expect(await screen.findByText("Held by us")).toBeInTheDocument();
    press("Let it go", await row("Wipro"));
    await reasonBox("Why", "they confirmed it");
    await confirm("Let it go");
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(bodyOf(holdOrg).safeParse(sent()[0].body).success).toBe(true);
    expect(bodyOf(releaseOrg).safeParse(sent()[1].body).success).toBe(true);
  });
});

describe("whose bank account it is", () => {
  const file = { id: "f-1", originalName: "cheque.jpg" };

  it("can't be said yes to without the expert's ₹1 or a file, and says what is missing", async () => {
    openTab("accounts");
    press("Decide", await row("Rohan Kapoor"));
    const shown = await dialog();
    expect(shown.getByText("R KAPOOR")).toBeInTheDocument();
    expect(shown.getByText("71 out of 100")).toBeInTheDocument();
    fireEvent.click(shown.getByLabelText(/Yes, it’s theirs/));
    expect(
      shown.getByText(/need to send a cancelled cheque/),
    ).toBeInTheDocument();
    await reasonBox("Why", "looks like them");
    expect(
      shown.getByRole("button", { name: "Yes, it’s theirs" }),
    ).toBeDisabled();
  });

  it("is refused with the version that was read, and stays open when a new file came in", async () => {
    openTab("accounts", {
      [NAMES]: {
        total: 1,
        waiting: 1,
        accounts: [account({ documents: [file] })],
      },
      [`POST ${NAMES}`]: refusal("EVIDENCE_CHANGED", "They sent a new file."),
    });
    press("Decide", await row("Rohan Kapoor"));
    const shown = await dialog();
    expect(shown.getByRole("link", { name: "cheque.jpg" })).toHaveAttribute(
      "href",
      "/api/support/attachments/f-1",
    );
    fireEvent.click(shown.getByLabelText(/No, or we can’t tell/));
    await reasonBox("Why", "it is their brother's");
    await confirm("No, refuse it");
    expect(
      await screen.findByText("They sent a new file."),
    ).toBeInTheDocument();
    expect(bodyOf(nameCheck).parse(sent()[0].body)).toMatchObject({
      payoutAccountId: ID,
      decision: "REFUSE",
      reviewedEvidenceVersion: VERSION,
    });
  });

  it("is said yes to on the ₹1 with a close name, naming no file", async () => {
    openTab("accounts", {
      [NAMES]: {
        total: 1,
        waiting: 1,
        accounts: [account({ provenClose: true, rupeeProven: true })],
      },
      [`POST ${NAMES}`]: {},
    });
    press("Decide", await row("Rohan Kapoor"));
    fireEvent.click((await dialog()).getByLabelText(/Yes, it’s theirs/));
    await reasonBox("Why", "initial only");
    await confirm("Yes, it’s theirs");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(nameCheck).parse(sent()[0].body)).toMatchObject({
      decision: "APPROVE",
    });
    expect(sent()[0].body).not.toHaveProperty("documentId");
  });

  it("unfreezes one payee, naming the account the money goes to and why it was frozen", async () => {
    openTab("accounts", {
      [FROZEN]: {
        payees: [
          {
            payee: "EXPERT",
            payeeId: ID,
            userId: "u-5",
            name: "Imran Sheikh",
            bankName: "SBI",
            last4: "9021",
            frozenAt: "2026-12-01T00:00:00Z",
            returnedPaise: 940_000,
            returnedAt: "2026-12-01T00:00:00Z",
          },
        ],
      },
      [`POST ${FROZEN}`]: {},
    });
    const item = await row("Imran Sheikh");
    expect(item.getByText(/The bank sent back ₹9,400/)).toBeInTheDocument();
    press("Unfreeze", item);
    expect((await dialog()).getByRole("note")).toHaveTextContent(
      /money goes to SBI, ends in 9021/,
    );
    await reasonBox("How you checked it was them", "called the number on file");
    await confirm("Unfreeze");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(unfreeze).parse(sent()[0].body)).toMatchObject({
      payee: "EXPERT",
      payeeId: ID,
    });
  });
});

it("reads the bank's answer again for an account that has waited over a day, and says what came back", async () => {
  const wait = (over: object) => ({
    payee: "EXPERT",
    payoutAccountId: ID,
    payeeId: "u-7",
    name: "Rajesh Kumar",
    isUpi: false,
    bankName: "HDFC Bank",
    last4: "4417",
    waitingSince: "2026-12-01T04:30:00.000Z",
    ...over,
  });
  openTab("accounts", {
    [WAITS]: {
      total: 2,
      waits: [
        wait({}),
        wait({
          payee: "ORG",
          payoutAccountId: "0199a1b2-0000-7000-8000-0000000000e2",
          payeeId: "org-1",
          name: "Wipro",
        }),
      ],
    },
    [`POST ${WAITS}`]: { answer: "NOT_YET" },
  });
  expect((await row("Wipro")).getByRole("link")).toHaveAttribute(
    "href",
    "/dashboard/admin/organizations/org-1",
  );
  const item = await row("Rajesh Kumar");
  expect(item.getByText(/HDFC Bank, ends in 4417/)).toBeInTheDocument();
  press("Read the answer", item);
  await reasonBox("Why", "they wrote to us about it");
  await confirm("Read the answer");
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      title: "The bank still hasn’t answered",
    }),
  );
  expect(bodyOf(readWait).parse(sent()[0].body)).toMatchObject({
    payee: "EXPERT",
    payoutAccountId: ID,
  });
});

describe("limits and stop", () => {
  it("stops everything, saying how much can't be called back", async () => {
    openTab("limits", {
      [`POST ${CONTROLS}/stop`]: { onTheirWay: { notice: null } },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Stop all payouts" }),
    );
    expect((await dialog()).getByRole("note")).toHaveTextContent(
      "2 payouts, ₹15,000 in all, may already be on the way",
    );
    await reasonBox("Why", "the bank is failing them");
    await confirm("Stop all payouts");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(stopAll).safeParse(sent()[0].body).success).toBe(true);
  });

  it("starts again only when stopped, and shows a refused sign-in", async () => {
    openTab("limits", {
      [CONTROLS]: controls({ payoutsStopped: true }),
      [`POST ${CONTROLS}/resume`]: refusal(
        "STEP_UP_REQUIRED",
        "Sign in again.",
        403,
      ),
    });
    expect(
      await screen.findByText("All payouts are stopped"),
    ).toBeInTheDocument();
    press("Start payouts again");
    await reasonBox("Why", "the bank is back");
    await confirm("Start payouts");
    expect(await screen.findByText("Sign in again.")).toBeInTheDocument();
    expect(bodyOf(resumeAll).safeParse(sent()[0].body).success).toBe(true);
  });

  it("sends only the limits that changed, in paise, and an empty cap as none", async () => {
    openTab("limits", { [`PATCH ${CONTROLS}`]: {} });
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    const shown = await dialog();
    await reasonBox("Why", "a quiet month");
    const save = shown.getByRole("button", { name: "Save the limits" });
    expect(save).toBeDisabled();
    type(/Goes by itself, up to/, "");
    expect(save).toBeDisabled();
    type(/Goes by itself, up to/, "5000.50");
    type(/Most to one expert in a day/, "");
    expect(shown.getByLabelText("What changes")).toHaveTextContent(
      "from ₹1,00,000 to No limit",
    );
    await confirm("Save the limits");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].method).toBe("PATCH");
    expect(sent()[0].body).toEqual({
      autoApproveLimitPaise: 500_050,
      expertDailyCapPaise: null,
      reason: "a quiet month",
    });
    expect(bodyOf(limitsRoute).safeParse(sent()[0].body).success).toBe(true);
  });

  it("lists who is paused, by whom and why, and starts one again", async () => {
    openTab("limits", { [`POST ${CONTROLS}/experts/cp-9/resume`]: {} });
    const item = await row("Vikram Shah");
    expect(item.getByText(/by Ira Sen: checking a report/)).toBeInTheDocument();
    press("Start again", item);
    await reasonBox("Why", "it was nothing");
    await confirm("Start again");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(resumeOne).safeParse(sent()[0].body).success).toBe(true);
  });
});

describe("held pay", () => {
  const EARNINGS = "/api/admin/earnings";
  const earning = (over: object = {}) => ({
    id: "e-1",
    paymentId: "p-1",
    expertProfileId: "cp-1",
    expertSharePaise: 240_000,
    status: "HELD",
    holdUntilAt: null,
    holds: [
      {
        reason: "OPERATOR",
        placedAt: "2026-12-01T00:00:00Z",
        note: "asked for the recording",
        supportCase: null,
      },
    ],
    expertProfile: {
      userId: "u-2",
      user: { name: "Rohan Kapoor", email: null },
    },
    payment: { id: "p-1", buyer: null, booking: null },
    ...over,
  });
  const openEarnings = (rows: object[], routes: object = {}, query = "") =>
    openTab(
      "earnings",
      {
        [EARNINGS]: {
          earnings: rows,
          pagination: { total: 1, limit: 20, offset: 0, hasMore: false },
          expert: { id: "u-2", name: "Rohan Kapoor", email: null },
        },
        ...routes,
      },
      { query },
    );

  it("passes on the case it was opened for", async () => {
    openEarnings([earning()], {}, "&case=case-1");
    await row("Rohan Kapoor");
    expectLinksToKeepCase("case-1", 1);
  });

  it("says what holds it, and lifts only an admin's own hold", async () => {
    openEarnings(
      [
        earning(),
        earning({
          id: "e-2",
          expertProfile: {
            userId: "u-3",
            user: { name: "Sana Qureshi", email: null },
          },
          holds: [
            {
              reason: "SUPPORT_CASE",
              placedAt: "2026-12-01T00:00:00Z",
              note: null,
              supportCase: { id: "c-1", referenceNumber: "FAM-42" },
            },
          ],
        }),
      ],
      { [`POST ${EARNINGS}/e-1/release`]: { status: "HELD" } },
    );
    const byCase = await row("Sana Qureshi");
    expect(byCase.getByRole("link", { name: "case FAM-42" })).toHaveAttribute(
      "href",
      "/dashboard/admin/support/c_c-1",
    );
    expect(byCase.queryByRole("button")).toBeNull();
    const ours = await row("Rohan Kapoor");
    expect(ours.getByText(/asked for the recording/)).toBeInTheDocument();
    press("Let it go", ours);
    await reasonBox("Why", "they sent it");
    await confirm("Let it go");
    // The door answers what the pay became; a lifted hold is not always free pay.
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "That hold is lifted, but something else still holds the ₹2,400",
      }),
    );
  });

  it("opens on the expert a payment's link names, and names them", async () => {
    openEarnings([earning()], {}, "&expertProfileId=cp-1");
    await screen.findAllByText("Rohan Kapoor");
    expect(queryOf(EARNINGS)).toMatchObject({
      status: "HELD",
      expertProfileId: "cp-1",
    });
  });

  it("says a failed read failed", async () => {
    openTab("earnings", { [EARNINGS]: reply(500, {}) });
    expect(
      await screen.findByText("Experts’ pay could not be loaded"),
    ).toBeInTheDocument();
    expect(screen.queryByText("No pay is held")).toBeNull();
  });
});

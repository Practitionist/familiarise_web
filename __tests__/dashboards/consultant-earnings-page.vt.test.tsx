/**
 * @vitest-environment node
 */

/**
 * #1675 / #1527 W2 PR-Y — the consultant Earnings summary renders three
 * tiles and one list from `earnings-state.ts`. One row per bucket and one
 * COMPLETED payout: the tile sums, the hold date, the payout walk's net figure,
 * and no raw enum word anywhere in the DOM.
 */

import { expect, it } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  EarningsActivity,
  EarningsSummary,
  type EarningsResponse,
} from "@/app/dashboard/consultant/[consultantId]/(features)/earnings/EarningsBuckets";
import { PayoutWalkBody } from "@/app/dashboard/consultant/[consultantId]/(features)/earnings/PayoutWalkSheet";
import { sumEarningBuckets } from "@/lib/dashboard/earnings-state";

const NOW = new Date("2026-09-20T09:12:00Z");
const AT = "2026-09-18T10:00:00Z";

type Earning = EarningsResponse["earnings"][number];
type Payout = EarningsResponse["payouts"][number];

const earning = (
  id: string,
  status: Earning["status"],
  over: Partial<Earning> = {},
): Earning => ({
  id,
  expertProfileId: "cp_1",
  paymentId: `pay_${id}`,
  payoutId: null,
  grossAmountPaise: 100_000,
  platformFeePaise: 20_000,
  expertSharePaise: 80_000,
  refundedSharePaise: 0,
  role: "OWNER",
  shareBps: 10_000,
  status,
  holdUntilAt: "2026-09-25T09:12:00Z",
  paidAt: null,
  preHoldStatus: null,
  releasedFromPayoutId: null,
  holds: [],
  cycleOrdinal: null,
  createdAt: AT,
  updatedAt: AT,
  title: `Plan ${id}`,
  sponsorOrgName: null,
  payment: {
    id: `pay_${id}`,
    amountPaise: 118_000,
    originalAmountPaise: 100_000,
    createdAt: AT,
    paymentMethod: "CARD",
    organizationId: null,
    organization: null,
    legs: [],
    appointment: null,
  },
  payout: null,
  ...over,
});

const payout = (status: Payout["status"]): Payout => ({
  id: `po_${status}`,
  status,
  amountPaise: 80_000,
  tdsAmountPaise: 80,
  netAmountPaise: 79_920,
  recoveredPaise: 0,
  tdsRateAppliedBps: 10,
  tdsFinancialYear: "2026-27",
  processedAt: "2026-09-14T20:05:00Z",
  gatewayUtr: "UTR9",
  submitted: true,
  gatewayStatus: null,
  isInstant: false,
  failureReason: null,
  failureLine: null,
  attempt: 1,
  mustPayByAt: null,
  createdAt: "2026-09-14T20:00:00Z",
});

const data: EarningsResponse = {
  summary: {
    expertProfileId: "cp_1",
    totalEarnings: 0,
    pendingEarnings: 0,
    readyEarnings: 0,
    batchedEarnings: 0,
    paidEarnings: 0,
    heldEarnings: 0,
    pendingTrustEarnings: 0,
  },
  eligibility: {
    expertProfileId: "cp_1",
    isEligible: false,
    reason: "NO_ACCOUNT" as const,
    readyAmount: 75_000,
    minimumAmount: 50_000,
    hasPayoutAccount: false,
  },
  earnings: [
    earning("a", "READY", { refundedSharePaise: 5_000 }),
    earning("b", "PENDING", { sponsorOrgName: "Acme Corp" }),
    earning("c", "PAID", { payoutId: "po_COMPLETED" }),
  ],
  payouts: [payout("COMPLETED")],
  // The read's whole-account sums (Y-1's arithmetic run server-side).
  totals: sumEarningBuckets(
    [
      earning("a", "READY", { refundedSharePaise: 5_000 }),
      earning("b", "PENDING"),
      earning("c", "PAID"),
    ],
    [payout("COMPLETED")],
  ),
  pagination: { total: 3, limit: 200, offset: 0, hasMore: false },
  payoutsPaused: false,
  perPayoutCapPaise: null,
  nextBatchTakesPaise: null,
  owedPaise: 0,
  livePayoutsEnabled: false,
};

const render = (node: React.ReactElement) =>
  renderToStaticMarkup(node).replaceAll("&#x27;", "'");

it("sums the tiles, shows the hold date and the sponsor, and never a raw enum", () => {
  const html = render(
    <>
      <EarningsSummary
        consultantId="c_1"
        data={data}
        now={NOW}
        stats={{ rows: [], lifetimePaise: 0, waitingByEvent: {} }}
      />
      <EarningsActivity consultantId="cp-1" data={data} now={NOW} />
    </>,
  );
  // Available = 80,000 − 5,000; Pending = 80,000; Paid out = 79,920 net.
  expect(html).toContain("₹750.00");
  expect(html).toContain("₹800.00");
  expect(html).toContain("₹799.20");
  expect(html).toContain("Payouts begin at launch");
  expect(html).toContain("Add your bank account to get paid");
  // Straight to the hub section.
  expect(html).toContain("/dashboard/consultant/c_1/settings/get-paid");
  expect(html).toContain("Lifetime");
  // The tile keeps "Paid out" for its COMPLETED-only sum (QA #1774 case 3).
  expect(html).toContain("Paid out");
  expect(html).toMatch(/₹1,000\.00.*−.*₹200\.00.*platform.*₹800\.00.*yours/);
  expect(html).not.toMatch(/\b(READY|BATCHED|PENDING_TRUST|PROCESSING|HELD)\b/);
});

it("the Pending and Payouts segments carry the hold date, the sponsor and the walk", () => {
  const pending = render(
    <EarningsActivity
      consultantId="cp-1"
      data={data}
      now={NOW}
      initialSegment="PENDING"
    />,
  );
  expect(pending).toContain("available on 25 Sep");
  expect(pending).toContain("Acme Corp");

  const paid = render(
    <EarningsActivity
      consultantId="cp-1"
      data={data}
      now={NOW}
      initialSegment="PAID_OUT"
    />,
  );
  expect(paid).toContain("Paid 15 Sep · UTR UTR9");
  // The segment lists every payout with its state, so it is "Payouts"; the
  // tile keeps "Paid out" for its COMPLETED-only sum (QA #1774 case 3).
  expect(paid).toContain(">Payouts<span");
  expect(paid).toContain("Every payout and where it is");
  expect(paid).toContain("Payouts include earnings from");
  expect(paid).not.toContain('role="tab"');
  expect(paid).toContain('aria-pressed="true"');

  const walk = render(<PayoutWalkBody payout={data.payouts[0]} />);
  expect(walk).toContain("₹799.20");
  expect(walk).toContain("TDS @ 0.1% (s.194-O)");
  expect(walk).toContain("UTR9");
});

it("an Available row names no Tuesday while the ready balance is below the minimum", () => {
  const live = (readyAmount: number) =>
    render(
      <EarningsActivity
        consultantId="cp-1"
        data={{
          ...data,
          livePayoutsEnabled: true,
          eligibility: {
            ...data.eligibility,
            reason: readyAmount < 25_000 ? "BELOW_MINIMUM" : null,
            readyAmount,
          },
        }}
        now={NOW}
      />,
    );
  expect(live(20_000)).toContain(
    "Goes into a weekly payout once your available balance reaches ₹250.",
  );
  expect(live(25_000)).toContain(
    "Goes into the weekly payout on Tue 22 Sep, or use Get paid now.",
  );
});

it("the eligibility bar says the ready money goes into Tuesday's weekly payout", () => {
  const html = render(
    <EarningsSummary
      consultantId="c_1"
      data={{
        ...data,
        eligibility: { ...data.eligibility, isEligible: true, reason: null },
      }}
      now={NOW}
    />,
  );
  expect(html).toContain("₹750.00 ready. Goes into Tuesday's weekly payout.");
});

it("an Available row names no Tuesday while a gate refuses every payout", () => {
  // The fixture's expert has no verified payout account (NO_ACCOUNT).
  const html = render(
    <EarningsActivity
      consultantId="cp-1"
      data={{ ...data, livePayoutsEnabled: true }}
      now={NOW}
    />,
  );
  expect(html).toContain(
    "Goes into a weekly payout once payouts on your account are active.",
  );
  expect(html).not.toContain("Goes into the weekly payout on");
});

it("the Summary's next-payout line names no Tuesday while a gate refuses every payout", () => {
  // The fixture's expert has no verified payout account (NO_ACCOUNT).
  const html = render(
    <EarningsSummary
      consultantId="c_1"
      data={{ ...data, livePayoutsEnabled: true }}
      now={NOW}
    />,
  );
  expect(html).toContain(
    "Goes into a weekly payout once payouts on your account are active.",
  );
  expect(html).not.toContain("next: Tue");
});

it("while payouts are paused the Summary and the Available rows name no Tuesday and never say why", () => {
  // ₹750 ready with a verified account, and payouts paused.
  const paused: EarningsResponse = {
    ...data,
    livePayoutsEnabled: true,
    payoutsPaused: true,
    eligibility: { ...data.eligibility, isEligible: true, reason: null },
  };
  const html = render(
    <>
      <EarningsSummary consultantId="c_1" data={paused} now={NOW} />
      <EarningsActivity consultantId="cp-1" data={paused} now={NOW} />
    </>,
  );
  expect(html).toContain(
    "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.",
  );
  expect(html).not.toMatch(/Tuesday|Tue \d/);
  // Each available row carries the short line; the full sentence is on the Summary once.
  const rows = render(
    <EarningsActivity consultantId="cp-1" data={paused} now={NOW} />,
  );
  expect(rows).toContain("Payouts are paused at the moment.");
  expect(rows).not.toContain("Your balance is unchanged.");
});

// ₹8,000 ready; under a ₹5,000 cap Tuesday's payout takes ₹5,000.
const aboveCap: EarningsResponse = {
  ...data,
  livePayoutsEnabled: true,
  perPayoutCapPaise: 500_000,
  nextBatchTakesPaise: 500_000,
  eligibility: {
    ...data.eligibility,
    isEligible: true,
    reason: null,
    readyAmount: 800_000,
  },
};

it("above the cap per payout the Summary names what Tuesday's payout takes", () => {
  expect(
    render(<EarningsSummary consultantId="c_1" data={aboveCap} now={NOW} />),
  ).toContain(
    "₹8,000.00 ready. ₹5,000.00 goes into Tuesday's weekly payout; the rest follows in later weekly payouts.",
  );
});

it("above the cap per payout each Available row names no day and points to the schedule", () => {
  const rows = render(
    <EarningsActivity consultantId="cp-1" data={aboveCap} now={NOW} />,
  );
  expect(rows).toContain(
    "Goes into a weekly payout, or use Get paid now. When you get paid shows the day.",
  );
  expect(rows).not.toContain("Goes into the weekly payout on");
});

it("an expert who owes money reads one line saying how much and how it is taken; one who owes nothing reads none", () => {
  const owing = render(
    <EarningsSummary
      consultantId="c_1"
      data={{ ...data, owedPaise: 1_045_000 }}
      now={NOW}
      stats={null}
    />,
  );
  expect(owing).toContain(
    "You owe ₹10,450 from a session that was refunded after you were paid. We take it from your next payouts, and each payout still sends you at least ₹250.",
  );
  expect(
    render(
      <EarningsSummary consultantId="c_1" data={data} now={NOW} stats={null} />,
    ),
  ).not.toContain("You owe");
});

/**
 * @vitest-environment node
 */

/**
 * The expert Earnings summary renders three
 * tiles and one list from `earnings-state.ts`. One row per bucket and one
 * COMPLETED payout: the tile sums, the hold date, the payout walk's net figure,
 * and no raw enum word anywhere in the DOM.
 */

import { expect, it } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  EarningsActivity,
  EarningsSummary,
  type EarningsResponse,
} from "@/app/dashboard/expert/[expertId]/(features)/earnings/EarningsBuckets";
import { PayoutWalkBody } from "@/app/dashboard/expert/[expertId]/(features)/earnings/PayoutWalkSheet";
import { data, earning } from "../fixtures/expert-earnings-response";

const NOW = new Date("2026-09-20T09:12:00Z");

const render = (node: React.ReactElement) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      {node}
    </QueryClientProvider>,
  ).replaceAll("&#x27;", "'");

it("sums the tiles, shows the hold date and the sponsor, and never a raw enum", () => {
  const html = render(
    <>
      <EarningsSummary
        expertId="c_1"
        data={data}
        now={NOW}
        stats={{ rows: [], lifetimePaise: 0, waitingByEvent: {} }}
      />
      <EarningsActivity expertId="cp-1" data={data} now={NOW} />
    </>,
  );
  // Available = 80,000 − 5,000; Pending = 80,000; Paid out = 79,920 net.
  expect(html).toContain("₹750.00");
  expect(html).toContain("₹800.00");
  expect(html).toContain("₹799.20");
  expect(html).toContain("Payouts begin at launch");
  expect(html).toContain("Add your bank account to get paid");
  // Straight to the hub section.
  expect(html).toContain("/dashboard/expert/c_1/settings/get-paid");
  expect(html).toContain("Lifetime");
  // The tile keeps "Paid out" for its COMPLETED-only sum (QA #1774 case 3).
  expect(html).toContain("Paid out");
  expect(html).toMatch(/₹1,000\.00.*−.*₹200\.00.*platform.*₹800\.00.*yours/);
  expect(html).not.toMatch(/\b(READY|BATCHED|PENDING_TRUST|PROCESSING|HELD)\b/);
});

it("says when class money is paid, to an expert with a class share pending", () => {
  const withType = (appointmentType: string) => {
    const pending = earning("e_class", "PENDING");
    return render(
      <EarningsSummary
        expertId="c_1"
        data={{
          ...data,
          earnings: [
            {
              ...pending,
              payment: {
                ...pending.payment,
                appointment: { appointmentType },
              } as typeof pending.payment,
            },
          ],
        }}
        now={NOW}
        stats={{ rows: [], lifetimePaise: 0, waitingByEvent: {} }}
      />,
    );
  };
  const line =
    "A class pays you for each session after it is held and a 7-day hold";
  expect(withType("CLASS")).toContain(line);
  expect(withType("CONSULTATION")).not.toContain(line);
});

it("the Pending and Payouts segments carry the hold date, the sponsor and the walk", () => {
  const pending = render(
    <EarningsActivity
      expertId="cp-1"
      data={data}
      now={NOW}
      initialSegment="PENDING"
    />,
  );
  expect(pending).toContain("available on 25 Sep");
  expect(pending).toContain("Acme Corp");

  const paid = render(
    <EarningsActivity
      expertId="cp-1"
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
        expertId="cp-1"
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
      expertId="c_1"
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
      expertId="cp-1"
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
      expertId="c_1"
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
      <EarningsSummary expertId="c_1" data={paused} now={NOW} />
      <EarningsActivity expertId="cp-1" data={paused} now={NOW} />
    </>,
  );
  expect(html).toContain(
    "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.",
  );
  expect(html).not.toMatch(/Tuesday|Tue \d/);
  // Each available row carries the short line; the full sentence is on the Summary once.
  const rows = render(
    <EarningsActivity expertId="cp-1" data={paused} now={NOW} />,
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
    render(<EarningsSummary expertId="c_1" data={aboveCap} now={NOW} />),
  ).toContain(
    "₹8,000.00 ready. ₹5,000.00 goes into Tuesday's weekly payout; the rest follows in later weekly payouts.",
  );
});

it("above the cap per payout each Available row names no day and points to the schedule", () => {
  const rows = render(
    <EarningsActivity expertId="cp-1" data={aboveCap} now={NOW} />,
  );
  expect(rows).toContain(
    "Goes into a weekly payout, or use Get paid now. When you get paid shows the day.",
  );
  expect(rows).not.toContain("Goes into the weekly payout on");
});

it("an expert who owes money reads one line saying how much and how it is taken; one who owes nothing reads none", () => {
  const owing = render(
    <EarningsSummary
      expertId="c_1"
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
      <EarningsSummary expertId="c_1" data={data} now={NOW} stats={null} />,
    ),
  ).not.toContain("You owe");
});

/**
 * @vitest-environment node
 */

/**
 * #1675 / #1527 W2 PR-Y — one derivation per earning and per payout. The
 * tables cover every EarningStatus and every PayoutStatus so a new enum value
 * fails here before it reaches the page as a raw word; the flag pin keeps the
 * timing copy honest while disbursement is off; the source guard keeps
 * gateway internals out of the expert-facing payout read.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { EarningStatus, PayoutStatus } from "@prisma/client";
import {
  PAYOUTS_PAUSED_MESSAGE,
  PAYOUTS_PAUSED_SHORT,
} from "@/lib/payments/payouts/constants";
import {
  deriveEarningPresentation,
  derivePayoutPresentation,
  moneyWalk,
  nextClearDate,
  nextPayoutCopy,
  sanitizePayoutFailure,
  sumEarningBuckets,
  type EarningRowInput,
  type PayoutRowInput,
  shownToExpert,
  takingBatchAt,
  batchPayoutTimes,
  isPayoutBlocked,
  withSubmittedFlag,
} from "@/lib/dashboard/earnings-state";

const NOW = new Date("2026-09-20T09:12:00Z"); // a Sunday
const IN_5D = new Date("2026-09-25T09:12:00Z");
const LIVE = {
  now: NOW,
  livePayoutsEnabled: true,
  readyPaise: 80_000,
  batchPayoutsCreatedAt: [],
  payoutBlocked: false,
  payoutsPaused: false,
  nextBatchTakesPaise: null,
};
const OFF = { ...LIVE, livePayoutsEnabled: false };
const PAUSED =
  "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.";
const PAUSED_ROW = "Payouts are paused at the moment.";

const earning = (
  status: EarningStatus,
  over: Partial<EarningRowInput> = {},
): EarningRowInput => ({
  status,
  holdUntilAt: IN_5D,
  expertSharePaise: 80_000,
  refundedSharePaise: 0,
  ...over,
});

const payout = (
  status: PayoutStatus,
  over: Partial<PayoutRowInput> = {},
): PayoutRowInput => ({
  status,
  amountPaise: 100_000,
  tdsAmountPaise: 100,
  netAmountPaise: 99_900,
  recoveredPaise: 0,
  tdsRateAppliedBps: 10,
  processedAt: "2026-09-14T20:05:00Z",
  gatewayUtr: "UTR123",
  submitted: true,
  gatewayStatus: null,
  failureReason: null,
  createdAt: "2026-09-14T20:00:00Z",
  ...over,
});

describe("deriveEarningPresentation — every EarningStatus lands in one bucket", () => {
  it.each<[EarningStatus, string, string, RegExp]>([
    [
      "READY",
      "AVAILABLE",
      "Available",
      /^Goes into the weekly payout on Tue 22 Sep, or use Get paid now\.$/,
    ],
    ["BATCHED", "AVAILABLE", "In this week's payout", /this week/],
    ["PENDING", "PENDING", "Pending", /^available on 25 Sep$/],
    ["HELD", "PENDING", "On hold", /account review/],
    [
      "PENDING_TRUST",
      "PENDING",
      "Waiting for Acme",
      /Acme's first paid invoice/,
    ],
    ["PAID", "PAID_OUT", "Paid", /bank/],
    ["REFUNDED", "REFUNDED", "Refunded", /^Refunded to the learner\.$/],
  ])("%s → %s", (status, bucket, label, line) => {
    const p = deriveEarningPresentation(
      earning(status, { sponsorOrgName: "Acme" }),
      LIVE,
    );
    expect(p.bucket).toBe(bucket);
    expect(p.label).toBe(label);
    expect(p.line).toMatch(line);
    expect(p.availableOn).toEqual(status === "PENDING" ? IN_5D : null);
  });

  it("covers the whole enum", () => {
    expect(Object.values(EarningStatus)).toHaveLength(7);
  });

  it("a dispute hold reads plainly and stays out of Available; a null hold and a matured hold read honestly", () => {
    const held = deriveEarningPresentation(
      earning("HELD", { holds: [{ reason: "DISPUTE" }] }),
      LIVE,
    );
    expect(held.line).toBe("On hold — payment under review");
    expect(held.bucket).toBe("PENDING");
    expect(
      deriveEarningPresentation(earning("PENDING", { holdUntilAt: null }), LIVE)
        .line,
    ).toBe("available after your sessions");
    expect(
      deriveEarningPresentation(
        earning("PENDING", { holdUntilAt: "2026-09-01T00:00:00Z" }),
        LIVE,
      ).line,
    ).toBe("releasing shortly");
  });

  it("a READY row names no Tuesday while the whole ready balance is below ₹250", () => {
    const below = deriveEarningPresentation(earning("READY"), {
      ...LIVE,
      readyPaise: 24_999,
    });
    expect(below.line).toBe(
      "Goes into a weekly payout once your available balance reaches ₹250.",
    );
  });

  it("a READY row names no Tuesday while a gate refuses every payout", () => {
    // ₹300 ready on Mon 18 Jan with no verified payout account.
    expect(
      deriveEarningPresentation(earning("READY"), {
        ...LIVE,
        readyPaise: 30_000,
        payoutBlocked: isPayoutBlocked("NO_ACCOUNT"),
      }).line,
    ).toBe(
      "Goes into a weekly payout once payouts on your account are active.",
    );
    expect(
      (
        [
          "NO_ACCOUNT",
          "UNVERIFIED",
          "PAYOUT_ACCOUNT_FROZEN",
          "PAYOUT_ACCOUNT_COOLING_OFF",
          "NON_INDIA",
          "BELOW_MINIMUM",
          "LIVE_PAYOUTS_OFF",
          null,
        ] as const
      ).map(isPayoutBlocked),
    ).toEqual([true, true, true, true, true, false, false, false]);
  });

  it("with disbursement off, a batched row is reserved, not in transit", () => {
    const p = deriveEarningPresentation(earning("BATCHED"), OFF);
    expect(p.label).toBe("Available");
    expect(p.line).toMatch(/until payouts begin/);
  });
});

describe("derivePayoutPresentation — every PayoutStatus has one label and one line", () => {
  it.each<[PayoutStatus, string, string, RegExp]>([
    [
      "PENDING",
      "Being reviewed",
      "neutral",
      /^Our team is checking this payout before it's sent\.$/,
    ],
    ["APPROVED", "Approved", "neutral", /^Approved and waiting to be sent\.$/],
    ["PROCESSING", "On its way", "info", /Sent to your bank/],
    ["COMPLETED", "Paid", "success", /^Paid 15 Sep · UTR UTR123$/], // 20:05 UTC is the 15th in IST
    [
      "FAILED",
      "Failed",
      "warning",
      /^We couldn't send this payout; it goes out with the next weekly payout$/,
    ],
    ["CANCELLED", "Cancelled", "neutral", /stays in your balance/],
    ["REVERSED", "Returned by your bank", "critical", /account details/],
  ])("%s → %s", (status, label, tone, line) => {
    const p = derivePayoutPresentation(payout(status));
    expect(p.label).toBe(label);
    expect(p.tone).toBe(tone);
    expect(p.line).toMatch(line);
  });

  it("covers the whole enum", () => {
    expect(Object.values(PayoutStatus)).toHaveLength(7);
  });

  it("a claimed payout the gateway has not acknowledged is being sent, not sent", () => {
    const p = derivePayoutPresentation(
      payout("PROCESSING", { submitted: false }),
    );
    expect([p.label, p.line]).toEqual([
      "Being sent",
      "Being sent to your bank.",
    ]);
  });

  it.each([
    [
      "no status yet, claimed with no reply",
      null,
      false,
      "Being sent",
      "Being sent to your bank.",
    ],
    [
      "PENDING",
      "PENDING",
      true,
      "Approved",
      "Approved and waiting to be sent.",
    ],
    ["QUEUED", "QUEUED", true, "Approved", "Approved and waiting to be sent."],
    [
      "SCHEDULED",
      "SCHEDULED",
      true,
      "Approved",
      "Approved and waiting to be sent.",
    ],
    ["PROCESSING", "PROCESSING", true, "On its way", "Sent to your bank"],
    [
      "PROCESSED before the local row catches up",
      "PROCESSED",
      true,
      "On its way",
      "Sent to your bank",
    ],
    [
      "no status, submitted before the status was kept",
      null,
      true,
      "On its way",
      "Sent to your bank",
    ],
    [
      "REVERSED, submitted",
      "REVERSED",
      true,
      "Being sent",
      "Being sent to your bank.",
    ],
    [
      "REJECTED, submitted",
      "REJECTED",
      true,
      "Being sent",
      "Being sent to your bank.",
    ],
    [
      "CANCELLED, submitted",
      "CANCELLED",
      true,
      "Being sent",
      "Being sent to your bank.",
    ],
    [
      "FAILED, submitted",
      "FAILED",
      true,
      "Being sent",
      "Being sent to your bank.",
    ],
    [
      "FAILED, never submitted",
      "FAILED",
      false,
      "Being sent",
      "Being sent to your bank.",
    ],
  ] as const)(
    "a PROCESSING payout with RazorpayX %s",
    (_, gatewayStatus, submitted, label, line) => {
      const p = derivePayoutPresentation(
        payout("PROCESSING", { gatewayStatus, submitted }),
      );
      expect([p.label, p.line]).toEqual([label, line]);
    },
  );

  it("a failure reason is plain words, never the gateway's text or its ids", () => {
    const raw = "Gateway accepted (pout_ABC123); post-submit DB write failed";
    expect(sanitizePayoutFailure(raw)).toBe("we couldn't send this payout");
    expect(sanitizePayoutFailure("invalid_account_number")).toBe(
      "your bank details did not match",
    );
    // Idempotent, so the read can sanitise on the server and the client again.
    expect(sanitizePayoutFailure("your bank details did not match")).toBe(
      "your bank details did not match",
    );
    expect(
      derivePayoutPresentation(payout("FAILED", { failureReason: raw })).line,
    ).not.toMatch(/pout_/);
  });
});

describe("nextPayoutCopy and the tile sums", () => {
  it("is flag-aware: safe-with-us when off, the next Tuesday in the payout zone when on", () => {
    expect(nextPayoutCopy(NOW, false, false, false)).toBe(
      "Payouts begin at launch — your balance is safe with us",
    );
    // The Monday 20:00 UTC batch is Tuesday 01:30 IST.
    expect(
      nextPayoutCopy(new Date("2026-09-21T10:00:00Z"), true, false, false),
    ).toBe(
      "Weekly payouts go out on Tuesday, or get paid now once a day · next: Tue 22 Sep",
    );
    // A Monday after 20:00 UTC rolls to the following week.
    // The window stays open until 23:00 UTC (04:30 IST), so it still names this Tuesday.
    expect(
      nextPayoutCopy(new Date("2026-09-21T20:00:01Z"), true, false, false),
    ).toBe(
      "Weekly payouts go out on Tuesday, or get paid now once a day · next: Tue 22 Sep",
    );
    expect(
      nextPayoutCopy(new Date("2026-09-21T23:00:01Z"), true, false, false),
    ).toBe(
      "Weekly payouts go out on Tuesday, or get paid now once a day · next: Tue 29 Sep",
    );
  });

  it("a window that already minted the expert's batch payout names the next Tuesday", () => {
    // 02:00 IST on Tue 19 Jan, inside the window; a batch payout was minted at 01:45 IST.
    const inWindow = new Date("2027-01-18T20:30:00Z");
    const minted = ["2027-01-18T20:15:00Z"];
    expect(takingBatchAt(inWindow, [])).toEqual(
      new Date("2027-01-18T20:00:00Z"),
    );
    expect(takingBatchAt(inWindow, minted)).toEqual(
      new Date("2027-01-25T20:00:00Z"),
    );
    // An instant payout does not spend the window.
    expect(
      batchPayoutTimes([
        { isInstant: true, createdAt: "2027-01-18T20:10:00Z" },
        { isInstant: false, createdAt: minted[0] },
      ]),
    ).toEqual(minted);
    expect(
      deriveEarningPresentation(earning("READY"), {
        ...LIVE,
        now: inWindow,
        batchPayoutsCreatedAt: minted,
      }).line,
    ).toBe("Goes into the weekly payout on Tue 26 Jan, or use Get paid now.");
  });

  it("names no Tuesday while a gate refuses every payout", () => {
    // ₹500 available with a frozen payout account.
    expect(
      nextPayoutCopy(
        NOW,
        true,
        isPayoutBlocked("PAYOUT_ACCOUNT_FROZEN"),
        false,
      ),
    ).toBe(
      "Goes into a weekly payout once payouts on your account are active.",
    );
  });

  it("names no day while payouts are stopped or the expert is paused, and never says which", () => {
    // ₹1,200 available on Sun 20 Sep while payouts are paused.
    const paused = { ...LIVE, readyPaise: 120_000, payoutsPaused: true };
    expect(deriveEarningPresentation(earning("READY"), paused).line).toBe(
      PAUSED_ROW,
    );
    expect(nextPayoutCopy(NOW, true, false, true)).toBe(PAUSED);
    // A gate the expert can fix is named before the pause.
    expect(nextPayoutCopy(NOW, true, true, true)).toBe(
      "Goes into a weekly payout once payouts on your account are active.",
    );
    expect(
      deriveEarningPresentation(earning("READY"), {
        ...paused,
        payoutBlocked: true,
      }).line,
    ).toBe(
      "Goes into a weekly payout once payouts on your account are active.",
    );
    expect(nextPayoutCopy(NOW, false, false, true)).toBe(
      "Payouts begin at launch — your balance is safe with us",
    );
  });

  it("above the cap per payout an available row names no day and points to the schedule", () => {
    // ₹8,000 available; under a ₹5,000 cap Tuesday's payout takes ₹5,000.
    const aboveCap = {
      ...LIVE,
      readyPaise: 800_000,
      nextBatchTakesPaise: 500_000,
    };
    expect(deriveEarningPresentation(earning("READY"), aboveCap).line).toBe(
      "Goes into a weekly payout, or use Get paid now. When you get paid shows the day.",
    );
    // At or under the cap the row keeps its day.
    expect(
      deriveEarningPresentation(earning("READY"), {
        ...aboveCap,
        nextBatchTakesPaise: null,
      }).line,
    ).toBe("Goes into the weekly payout on Tue 22 Sep, or use Get paid now.");
    // A pause is named first.
    expect(
      deriveEarningPresentation(earning("READY"), {
        ...aboveCap,
        payoutsPaused: true,
      }).line,
    ).toBe(PAUSED_ROW);
  });

  it("the full paused sentence is the short row line and the rest, unchanged", () => {
    expect(PAYOUTS_PAUSED_SHORT).toBe(PAUSED_ROW);
    expect(PAYOUTS_PAUSED_MESSAGE.startsWith(PAYOUTS_PAUSED_SHORT)).toBe(true);
    expect(PAYOUTS_PAUSED_MESSAGE).toBe(PAUSED);
  });

  it("names this Tuesday's batch until its window closes at 04:30 IST", () => {
    // 01:31 IST on Tue 19 Jan 2027 is 20:01 UTC on Monday: the window is open.
    expect(
      nextPayoutCopy(new Date("2027-01-18T20:01:00Z"), true, false, false),
    ).toMatch(/next: Tue 19 Jan$/);
    // 04:31 IST is 23:01 UTC: the window has closed.
    expect(
      nextPayoutCopy(new Date("2027-01-18T23:01:00Z"), true, false, false),
    ).toMatch(/next: Tue 26 Jan$/);
  });

  it("Available nets refunds, Pending gathers the waiting states, trust-parked money has its own sum, Paid out is net of TDS", () => {
    const rows = [
      earning("READY", { refundedSharePaise: 5_000 }),
      earning("BATCHED"),
      earning("PENDING"),
      earning("HELD"),
      earning("PENDING_TRUST"),
      earning("PAID"),
      earning("REFUNDED", { refundedSharePaise: 80_000 }),
    ];
    const payouts = [payout("COMPLETED"), payout("FAILED"), payout("PENDING")];
    expect(sumEarningBuckets(rows, payouts)).toEqual({
      available: 155_000,
      pending: 160_000,
      paidOut: 99_900,
      awaitingOrg: 80_000,
    });
    expect(moneyWalk(payout("COMPLETED", { netAmountPaise: null }))).toEqual({
      share: 100_000,
      tds: 100,
      tdsRateBps: 10,
      recovered: 0,
      net: 99_900,
    });
  });

  it("a partly refunded trust-parked row counts only its remaining share", () => {
    expect(
      sumEarningBuckets(
        [earning("PENDING_TRUST", { refundedSharePaise: 30_000 })],
        [],
      ).awaitingOrg,
    ).toBe(50_000);
  });

  it("the next clearance date skips trust-parked rows, past holds and rows with no hold", () => {
    const IN_2D = new Date("2026-09-22T09:12:00Z");
    expect(
      nextClearDate(
        [
          earning("PENDING_TRUST", { holdUntilAt: IN_2D }),
          earning("PENDING", { holdUntilAt: "2026-09-19T00:00:00Z" }),
          earning("HELD", { holdUntilAt: null }),
          earning("PENDING"),
        ],
        NOW,
      ),
    ).toEqual(IN_5D);
    expect(
      nextClearDate([earning("PENDING_TRUST", { holdUntilAt: IN_2D })], NOW),
    ).toBeNull();
  });

  it("a zero row and a zero payout add nothing; a row refunded to its share nets to zero", () => {
    expect(
      sumEarningBuckets(
        [earning("READY", { expertSharePaise: 0 })],
        [
          payout("COMPLETED", {
            amountPaise: 0,
            tdsAmountPaise: 0,
            netAmountPaise: 0,
          }),
        ],
      ),
    ).toEqual({ available: 0, pending: 0, paidOut: 0, awaitingOrg: 0 });
    // The reversal writer caps the reversal at the share (earning-reversal-cas.ts), so
    // the floor a row can reach is exactly zero.
    expect(
      sumEarningBuckets([earning("READY", { refundedSharePaise: 80_000 })], [])
        .available,
    ).toBe(0);
  });
});

describe("the expert payout read never names gateway internals", () => {
  it("selects the money walk, the dates and the UTR, and turns the gateway id into a flag", () => {
    const src = readFileSync(
      join(process.cwd(), "lib/payments/payouts/payout-service.ts"),
      "utf8",
    );
    const start = src.indexOf("export const EXPERT_PAYOUT_SELECT");
    const select = src.slice(start, src.indexOf("} as const;", start));
    expect(select).toContain("gatewayUtr: true");
    expect(select).not.toMatch(/providerPayoutId|idempotencyKey|batchId/);
    const reader = src.slice(
      src.indexOf("export async function getExpertPayouts"),
    );
    expect(reader.slice(0, reader.indexOf("\n}\n"))).toContain(
      "withSubmittedFlag",
    );
  });

  it("keeps whether the gateway holds the payout, never its id", () => {
    const row = withSubmittedFlag({ id: "po-1", providerPayoutId: "pout_ABC" });
    expect(row).toEqual({ id: "po-1", submitted: true });
    expect(withSubmittedFlag({ id: "po-2", providerPayoutId: null })).toEqual({
      id: "po-2",
      submitted: false,
    });
  });
});

it("a failed payout shows the expert no withholding; a completed one shows its own", () => {
  const sent = { tdsAmountPaise: 1_000, netAmountPaise: 99_000 };
  const row = (status: "FAILED" | "COMPLETED") =>
    shownToExpert({ ...payout(status, sent), tdsFinancialYear: "2026-27" });
  expect(row("FAILED")).toMatchObject({
    tdsAmountPaise: 0,
    netAmountPaise: null,
    tdsFinancialYear: null,
  });
  expect(row("COMPLETED")).toMatchObject(sent);
});

it("a practice earning promises nothing in any unpaid status, and says so", () => {
  for (const status of [
    "READY",
    "BATCHED",
    "PENDING",
    "HELD",
    "PENDING_TRUST",
  ] as const) {
    expect(
      deriveEarningPresentation(earning(status, { practice: true }), LIVE),
    ).toMatchObject({
      label: "Practice",
      line: "A practice booking from before our payments went live. It isn't paid out.",
      availableOn: null,
    });
  }
  expect(
    deriveEarningPresentation(earning("PAID", { practice: true }), LIVE).label,
  ).toBe("Paid");
  expect(sanitizePayoutFailure("BEFORE_GO_LIVE: an earning's payment")).toBe(
    "it held practice bookings from before our payments went live, and those aren't paid out",
  );
});

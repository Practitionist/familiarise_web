/**
 * @vitest-environment node
 */

/**
 * The "When you get paid" section: each earning's state, the day its hold ends
 * and the Tuesday batch that takes it, in the payout zone; money that cannot be
 * dated, or payouts that are not live, carry no date.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  deriveEarningsSchedule,
  type EarningsScheduleRow,
} from "@/lib/dashboard/earnings-schedule";
import { EarningsScheduleView } from "@/app/dashboard/expert/[expertId]/(features)/earnings/EarningsSchedule";

// ₹12,000 mentorship, four weeks of one session, 20% fee: ₹9,600 in four ₹2,400 parts.
const PART = 240_000;
const WEEK_ONE_DATED = "2027-01-13T14:00:00.000Z"; // Wed; week one ended Wed 6 Jan 14:00 UTC
const TUE_19_JAN_BATCH = new Date("2027-01-18T20:00:00.000Z");

let lastOrder = 0;
/** A row of one earning, each newer than the last, unless `earnings` is given. */
const row = (over: Partial<EarningsScheduleRow>): EarningsScheduleRow => {
  const base: Omit<EarningsScheduleRow, "earnings"> = {
    planType: "mentorship",
    planId: "plan_1",
    title: "Career mentorship",
    appointmentId: "appt_1",
    startedOn: "2027-01-06T13:00:00.000Z",
    ordinal: null,
    status: "PENDING",
    holdUntilAt: null,
    wasPaid: false,
    payoutStatus: null,
    payoutSubmitted: false,
    payoutGatewayStatus: null,
    disputeHold: false,
    refundTiming: null,
    refundedBeforePayoutPaise: null,
    takenBackAfterPayoutPaise: null,
    moneyOwed: false,
    sharePaise: PART,
    refundedPaise: 0,
    paidAt: null,
    ...over,
  };
  lastOrder += 1;
  return {
    ...base,
    earnings: over.earnings ?? [
      {
        order: lastOrder,
        netPaise: Math.max(0, base.sharePaise - base.refundedPaise),
      },
    ],
  };
};

const mentorship = (week1: Partial<EarningsScheduleRow>) => [
  row({ ordinal: 0, holdUntilAt: WEEK_ONE_DATED, ...week1 }),
  row({ ordinal: 1 }),
  row({ ordinal: 2 }),
  row({ ordinal: 3 }),
];

const derive = (
  rows: EarningsScheduleRow[],
  now: string,
  livePayoutsEnabled = true,
  batchPayoutsCreatedAt: string[] = [],
  payoutBlocked = false,
  payoutsPaused = false,
  perPayoutCapPaise: number | null = null,
) =>
  deriveEarningsSchedule(
    { rows, livePayoutsEnabled },
    {
      now: new Date(now),
      batchPayoutsCreatedAt,
      payoutBlocked,
      payoutsPaused,
      perPayoutCapPaise,
    },
  );

const PAUSED =
  "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.";
const MON_14_DEC = "2026-12-14T10:00:00Z";
const CAP = 500_000;
const ON_15_DEC =
  "Goes into the weekly payout on Tue 15 Dec, or use Get paid now.";
const ON_22_DEC =
  "Goes into the weekly payout on Tue 22 Dec, or use Get paid now.";
const ON_29_DEC =
  "Goes into the weekly payout on Tue 29 Dec, or use Get paid now.";

/** Mon 14 Dec: each booking's lines as [amount, line], by appointment. */
const linesByBooking = (
  rows: EarningsScheduleRow[],
  perPayoutCapPaise: number | null,
) =>
  Object.fromEntries(
    derive(
      rows,
      MON_14_DEC,
      true,
      [],
      false,
      false,
      perPayoutCapPaise,
    ).groups.map((g) => [
      g.key.split(":")[2],
      g.lines.map((l) => [l.amountPaise, l.line]),
    ]),
  );
const ready = (appointmentId: string, sharePaise: number) =>
  row({ appointmentId, status: "READY", sharePaise });

describe("deriveEarningsSchedule", () => {
  it("reads a class's sessions by date, never as weeks, with one line for those still ahead", () => {
    const session = (ordinal: number, over: Partial<EarningsScheduleRow>) =>
      row({
        planType: "class",
        appointmentId: "class",
        ordinal,
        sharePaise: 50_000,
        ...over,
      });
    const [group] = derive(
      [
        session(0, { holdUntilAt: WEEK_ONE_DATED }),
        session(1, {}),
        session(2, {}),
      ],
      "2027-01-10T10:00:00Z",
    ).groups;
    expect(
      group.lines.map((l) => [l.partLabel, l.state, l.amountPaise, l.line]),
    ).toEqual([
      [null, "IN_HOLD", 50_000, expect.stringContaining("Available on")],
      [
        null,
        "NOT_DELIVERED",
        100_000,
        "Available 7 days after each session is held.",
      ],
    ]);
  });

  it("dates a delivered week's hold and its Tuesday batch; later weeks carry no date", () => {
    const [group] = derive(mentorship({}), "2027-01-10T10:00:00Z").groups;
    expect(group.title).toBe("Career mentorship");
    expect(group.lines.map((l) => [l.partLabel, l.state, l.label])).toEqual([
      ["Week 1", "IN_HOLD", "Pending"],
      ["Week 2", "NOT_DELIVERED", "Not delivered yet"],
      ["Week 3", "NOT_DELIVERED", "Not delivered yet"],
      ["Week 4", "NOT_DELIVERED", "Not delivered yet"],
    ]);
    const [week1, week2] = group.lines;
    expect(week1.line).toBe(
      "Available on Wed 13 Jan. Goes into the weekly payout on Tue 19 Jan.",
    );
    expect(week1.availableOn).toEqual(new Date(WEEK_ONE_DATED));
    expect(week1.expectedPayoutOn).toEqual(TUE_19_JAN_BATCH);
    expect(week1.amountPaise).toBe(PART);
    expect(week2.line).toBe(
      "Week 2. Available 7 days after this week's sessions are delivered.",
    );
    expect(week2.expectedPayoutOn).toBeNull();
  });

  it("an undelivered week sits beside the new-expert hold sentence", () => {
    const { notes } = derive(mentorship({}), "2027-01-10T10:00:00Z");
    expect(notes).toContain(
      "New experts have 3 extra days added to each hold, until 30 days have passed since your first paid booking and you have earned ₹10,000.",
    );
    expect(
      derive([row({ status: "READY" })], "2027-01-13T14:20:00Z").notes,
    ).toEqual([]);
  });

  it("an available week goes out in the next Tuesday batch", () => {
    const [week1] = derive(
      mentorship({ status: "READY" }),
      "2027-01-13T14:20:00Z",
    ).groups[0].lines;
    expect(week1.state).toBe("AVAILABLE");
    expect(week1.line).toBe(
      "Goes into the weekly payout on Tue 19 Jan, or use Get paid now.",
    );
    expect(week1.expectedPayoutOn).toEqual(TUE_19_JAN_BATCH);
  });

  it("names a batched earning by its payout's status", () => {
    const states = (["PENDING", "APPROVED", "PROCESSING"] as const).map(
      (payoutStatus) =>
        derive(
          [row({ status: "BATCHED", payoutStatus, payoutSubmitted: true })],
          "2027-01-13T14:20:00Z",
        ).groups[0].lines[0],
    );
    expect(states.map((l) => [l.state, l.label, l.line])).toEqual([
      [
        "IN_REVIEW",
        "Being reviewed",
        "Our team is checking this payout before it's sent.",
      ],
      ["APPROVED", "Approved", "Approved and waiting to be sent."],
      ["ON_ITS_WAY", "On its way", "Sent to your bank"],
    ]);
  });

  it("a claimed payout the gateway has not acknowledged reads as being sent", () => {
    const [line] = derive(
      [row({ status: "BATCHED", payoutStatus: "PROCESSING" })],
      "2027-01-13T14:20:00Z",
    ).groups[0].lines;
    expect([line.state, line.label, line.line]).toEqual([
      "ON_ITS_WAY",
      "Being sent",
      "Being sent to your bank.",
    ]);
  });

  it("a reversal line shows the amount reversed; a paid earning reversed in part shows the payout and the reversal", () => {
    const now = "2027-01-13T14:20:00Z";
    const paid = {
      status: "PAID" as const,
      wasPaid: true,
      paidAt: "2027-01-12T06:00:00.000Z",
    };
    const linesOf = (rows: EarningsScheduleRow[]) =>
      derive(rows, now)
        .groups.flatMap((g) => g.lines)
        .map((l) => [l.label, l.amountPaise, l.line]);
    // ₹2,400 paid, then reversed in full; ₹2,400 refunded in full before any payout.
    expect(
      linesOf([
        row({
          appointmentId: "a1",
          status: "REFUNDED",
          wasPaid: true,
          refundedPaise: PART,
        }),
        row({ appointmentId: "a2", status: "REFUNDED", refundedPaise: PART }),
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["Taken back", PART, "Taken back after a refund."],
        ["Refunded", PART, "Refunded to the learner."],
      ]),
    );
    // ₹2,400 paid on Tue 12 Jan, then ₹900 refunded on Wed 13 Jan.
    expect(
      linesOf([row({ ...paid, refundedPaise: 90_000, refundTiming: "after" })]),
    ).toEqual([
      ["Paid", PART, "Paid on Tue 12 Jan."],
      ["Taken back", 90_000, "Taken back after a refund."],
    ]);
    // ₹900 refunded before the payout, so ₹1,500 was paid.
    expect(
      linesOf([
        row({ ...paid, refundedPaise: 90_000, refundTiming: "before" }),
      ]),
    ).toEqual([
      ["Paid", 150_000, "Paid on Tue 12 Jan."],
      ["Refunded", 90_000, "Refunded to the learner."],
    ]);
  });

  describe("an earning reversed on both sides of its payout", () => {
    // ₹1,000 earning: ₹200 refunded while READY, ₹800 paid on Tue 12 Jan, then ₹100 refunded.
    const now = "2027-01-13T14:20:00Z";
    const both = {
      status: "PAID" as const,
      wasPaid: true,
      paidAt: "2027-01-12T06:00:00.000Z",
      sharePaise: 100_000,
      refundedPaise: 30_000,
      refundTiming: "mixed" as const,
    };
    const linesOf = (rows: EarningsScheduleRow[]) =>
      derive(rows, now)
        .groups.flatMap((g) => g.lines)
        .map((l) => [l.state, l.label, l.amountPaise, l.line]);

    it("with every reversal recorded: paid ₹800, refunded ₹200, taken back ₹100", () => {
      expect(
        linesOf([
          row({
            ...both,
            refundedBeforePayoutPaise: 20_000,
            takenBackAfterPayoutPaise: 10_000,
          }),
        ]),
      ).toEqual([
        ["PAID", "Paid", 80_000, "Paid on Tue 12 Jan."],
        ["CLAWED_BACK", "Taken back", 10_000, "Taken back after a refund."],
        ["REFUNDED", "Refunded", 20_000, "Refunded to the learner."],
      ]);
    });

    it("with a reversal made before the rows were kept: the lines it shows today", () => {
      expect(linesOf([row(both)])).toEqual([
        ["PAID", "Paid", 70_000, "Paid on Tue 12 Jan."],
        ["REFUNDED", "Refunded", 30_000, "Refunded to the learner."],
      ]);
    });

    it("refunded in full, ₹200 before the payout and ₹800 after: refunded ₹200, taken back ₹800", () => {
      expect(
        linesOf([
          row({
            ...both,
            status: "REFUNDED",
            refundedPaise: 100_000,
            refundedBeforePayoutPaise: 20_000,
            takenBackAfterPayoutPaise: 80_000,
          }),
        ]),
      ).toEqual([
        ["CLAWED_BACK", "Taken back", 80_000, "Taken back after a refund."],
        ["REFUNDED", "Refunded", 20_000, "Refunded to the learner."],
      ]);
    });
  });

  describe("a batched earning whose payout is PROCESSING reads RazorpayX's status", () => {
    const lineFor = (
      over: Pick<
        EarningsScheduleRow,
        "payoutGatewayStatus" | "payoutSubmitted"
      >,
    ) => {
      const [line] = derive(
        [row({ status: "BATCHED", payoutStatus: "PROCESSING", ...over })],
        "2027-01-13T14:20:00Z",
      ).groups[0].lines;
      return [line.state, line.label, line.line];
    };
    const SENDING = ["ON_ITS_WAY", "Being sent", "Being sent to your bank."];
    const APPROVED = [
      "APPROVED",
      "Approved",
      "Approved and waiting to be sent.",
    ];
    const SENT = ["ON_ITS_WAY", "On its way", "Sent to your bank"];

    it.each([
      ["no status, not submitted", null, false, SENDING],
      ["PENDING", "PENDING", true, APPROVED],
      ["QUEUED", "QUEUED", true, APPROVED],
      ["SCHEDULED", "SCHEDULED", true, APPROVED],
      ["PROCESSING", "PROCESSING", true, SENT],
      ["PROCESSED before the local row catches up", "PROCESSED", true, SENT],
      ["no status, submitted before the status was kept", null, true, SENT],
    ] as const)("%s", (_, payoutGatewayStatus, payoutSubmitted, words) => {
      expect(lineFor({ payoutGatewayStatus, payoutSubmitted })).toEqual(words);
    });

    it.each(["REVERSED", "REJECTED", "CANCELLED", "FAILED"] as const)(
      "%s while the local row is still PROCESSING never reads sent",
      (payoutGatewayStatus) => {
        expect(lineFor({ payoutGatewayStatus, payoutSubmitted: true })).toEqual(
          SENDING,
        );
        expect(
          lineFor({ payoutGatewayStatus, payoutSubmitted: false }),
        ).toEqual(SENDING);
      },
    );
  });

  it("names a Tuesday for money in hold only when that batch would see ₹250", () => {
    const now = "2027-01-10T10:00:00Z";
    const [alone] = derive(
      [
        row({
          status: "PENDING",
          holdUntilAt: WEEK_ONE_DATED,
          sharePaise: 20_000,
        }),
      ],
      now,
    ).groups[0].lines;
    expect(alone.line).toBe(
      "Available on Wed 13 Jan. Goes into a weekly payout once your available balance reaches ₹250.",
    );
    expect(alone.expectedPayoutOn).toBeNull();

    // Tue 12 Jan, after that week's window: ₹200 available and ₹100 out of hold
    // before the Mon 18 Jan window, so that batch sees ₹300.
    const lines = derive(
      [
        row({ appointmentId: "a1", status: "READY", sharePaise: 20_000 }),
        row({
          appointmentId: "a2",
          status: "PENDING",
          holdUntilAt: WEEK_ONE_DATED,
          sharePaise: 10_000,
        }),
      ],
      "2027-01-12T10:00:00Z",
    ).groups.flatMap((g) => g.lines);
    expect(lines.map((l) => l.line)).toEqual(
      expect.arrayContaining([
        "Goes into the weekly payout on Tue 19 Jan, or use Get paid now.",
        "Available on Wed 13 Jan. Goes into the weekly payout on Tue 19 Jan.",
      ]),
    );
  });

  it("a batch that pays the available money leaves a later hold to stand alone", () => {
    // Sun 10 Jan: ₹300 is available for the Tue 12 Jan batch, which pays it;
    // ₹200 leaves its hold on Wed 13 Jan and alone is below ₹250 on Tue 19 Jan.
    const lines = derive(
      [
        row({ appointmentId: "a1", status: "READY", sharePaise: 30_000 }),
        row({
          appointmentId: "a2",
          status: "PENDING",
          holdUntilAt: WEEK_ONE_DATED,
          sharePaise: 20_000,
        }),
      ],
      "2027-01-10T10:00:00Z",
    ).groups.flatMap((g) => g.lines);
    expect(lines.map((l) => [l.state, l.line, l.expectedPayoutOn])).toEqual(
      expect.arrayContaining([
        [
          "AVAILABLE",
          "Goes into the weekly payout on Tue 12 Jan, or use Get paid now.",
          new Date("2027-01-11T20:00:00.000Z"),
        ],
        [
          "IN_HOLD",
          "Available on Wed 13 Jan. Goes into a weekly payout once your available balance reaches ₹250.",
          null,
        ],
      ]),
    );
  });

  it("a window that already minted the expert's payout takes no more", () => {
    // 02:00 IST on Tue 19 Jan: this window minted the expert's payout at 01:45 IST,
    // and ₹500 leaves its hold at 03:00 IST, inside the same window.
    const [line] = derive(
      [
        row({
          status: "PENDING",
          holdUntilAt: "2027-01-18T21:30:00.000Z",
          sharePaise: 50_000,
        }),
      ],
      "2027-01-18T20:30:00Z",
      true,
      ["2027-01-18T20:15:00.000Z"],
    ).groups[0].lines;
    expect(line.line).toBe(
      "Available on Tue 19 Jan. Goes into the weekly payout on Tue 26 Jan.",
    );
    expect(line.expectedPayoutOn).toEqual(new Date("2027-01-25T20:00:00.000Z"));
  });

  it("names no payout day while a gate refuses every payout, and says why", () => {
    // Mon 18 Jan: ₹300 ready and ₹200 in hold, with no verified payout account.
    const schedule = derive(
      [
        row({ appointmentId: "a1", status: "READY", sharePaise: 30_000 }),
        row({
          appointmentId: "a2",
          status: "PENDING",
          holdUntilAt: "2027-01-20T14:00:00.000Z",
          sharePaise: 20_000,
        }),
      ],
      "2027-01-18T10:00:00Z",
      true,
      [],
      true,
    );
    const lines = schedule.groups.flatMap((g) => g.lines);
    expect(lines.map((l) => [l.line, l.expectedPayoutOn])).toEqual(
      expect.arrayContaining([
        [
          "Goes into a weekly payout once payouts on your account are active.",
          null,
        ],
        ["Available on Wed 20 Jan.", null],
      ]),
    );
    expect(schedule.notes).toEqual([
      "Payouts on your account aren't active right now. Get paid shows what's needed.",
    ]);
  });

  it("names no day while payouts are stopped or the expert is paused, and says so once", () => {
    // Mon 14 Dec: ₹1,200 available and ₹500 leaving its hold on Thu 17 Dec, while payouts are paused.
    const rows = [
      row({ appointmentId: "a1", status: "READY", sharePaise: 120_000 }),
      row({
        appointmentId: "a2",
        status: "PENDING",
        holdUntilAt: "2026-12-17T10:00:00.000Z",
        sharePaise: 50_000,
      }),
    ];
    const paused = derive(rows, MON_14_DEC, true, [], false, true);
    const lines = paused.groups.flatMap((g) => g.lines);
    expect(
      lines.map((l) => [l.state, l.amountPaise, l.line, l.expectedPayoutOn]),
    ).toEqual(
      expect.arrayContaining([
        ["AVAILABLE", 120_000, "Payouts are paused at the moment.", null],
        ["IN_HOLD", 50_000, "Available on Thu 17 Dec.", null],
      ]),
    );
    expect(lines).toHaveLength(2);
    expect(paused.notes).toEqual([PAUSED]);

    // A gate the expert can fix is named instead.
    const both = derive(rows, MON_14_DEC, true, [], true, true);
    expect(both.groups.flatMap((g) => g.lines).map((l) => l.line)).toEqual(
      expect.arrayContaining([
        "Goes into a weekly payout once payouts on your account are active.",
        "Available on Thu 17 Dec.",
      ]),
    );
    expect(both.notes).toEqual([
      "Payouts on your account aren't active right now. Get paid shows what's needed.",
    ]);
  });

  it("money a below-minimum batch leaves is dated by the batch that mints it", () => {
    // Sun 10 Jan: ₹100 is available for Tue 12 Jan, below ₹250, so that batch
    // mints nothing; ₹150 leaves its hold on Wed 13 Jan and Tue 19 Jan mints ₹250.
    const lines = derive(
      [
        row({ appointmentId: "a1", status: "READY", sharePaise: 10_000 }),
        row({
          appointmentId: "a2",
          status: "PENDING",
          holdUntilAt: WEEK_ONE_DATED,
          sharePaise: 15_000,
        }),
      ],
      "2027-01-10T10:00:00Z",
    ).groups.flatMap((g) => g.lines);
    expect(lines.map((l) => [l.state, l.line, l.expectedPayoutOn])).toEqual(
      expect.arrayContaining([
        [
          "AVAILABLE",
          "Goes into the weekly payout on Tue 19 Jan, or use Get paid now.",
          TUE_19_JAN_BATCH,
        ],
        [
          "IN_HOLD",
          "Available on Wed 13 Jan. Goes into the weekly payout on Tue 19 Jan.",
          TUE_19_JAN_BATCH,
        ],
      ]),
    );
  });

  it("money the batch leaves for an owed refund gets no day and is not counted", () => {
    // ₹300 whose payment owes a refund and ₹300 that is clear: the batch takes ₹300.
    const lines = derive(
      [
        row({
          appointmentId: "a1",
          status: "READY",
          sharePaise: 30_000,
          moneyOwed: true,
        }),
        row({ appointmentId: "a2", status: "READY", sharePaise: 30_000 }),
        row({
          appointmentId: "a3",
          status: "PENDING",
          holdUntilAt: WEEK_ONE_DATED,
          sharePaise: 20_000,
          moneyOwed: true,
        }),
      ],
      "2027-01-10T10:00:00Z",
    ).groups.flatMap((g) => g.lines);
    expect(
      lines.map((l) => [l.amountPaise, l.line, l.expectedPayoutOn]),
    ).toEqual(
      expect.arrayContaining([
        [
          30_000,
          "Goes into a weekly payout once this booking's refund or payment review is settled.",
          null,
        ],
        [
          30_000,
          "Goes into the weekly payout on Tue 12 Jan, or use Get paid now.",
          new Date("2027-01-11T20:00:00.000Z"),
        ],
        [20_000, "Available on Wed 13 Jan.", null],
      ]),
    );
  });

  it("tells money taken back after a payout from money refunded before one", () => {
    const lines = derive(
      [
        row({ appointmentId: "a1", status: "REFUNDED", wasPaid: true }),
        row({ appointmentId: "a2", status: "REFUNDED", wasPaid: false }),
      ],
      "2027-01-13T14:20:00Z",
    ).groups.map((g) => g.lines[0]);
    expect(lines.map((l) => [l.state, l.label, l.line])).toEqual([
      ["CLAWED_BACK", "Taken back", "Taken back after a refund."],
      ["REFUNDED", "Refunded", "Refunded to the learner."],
    ]);
  });

  it("nets refunds out of a line and sums rows that read the same line", () => {
    const [line] = derive(
      [
        row({ status: "READY", sharePaise: 200_000, refundedPaise: 50_000 }),
        row({ status: "READY", holdUntilAt: WEEK_ONE_DATED }),
      ],
      "2027-01-13T14:20:00Z",
    ).groups[0].lines;
    expect(line.amountPaise).toBe(150_000 + PART);
  });

  it("promises no date while payouts are not live", () => {
    const schedule = derive(
      [...mentorship({}), row({ appointmentId: "a2", status: "READY" })],
      "2027-01-10T10:00:00Z",
      false,
    );
    const lines = schedule.groups.flatMap((g) => g.lines);
    expect(lines.every((l) => l.expectedPayoutOn === null)).toBe(true);
    expect(lines.map((l) => l.line)).toEqual(
      expect.arrayContaining([
        "Available on Wed 13 Jan.",
        "Reserved for you until payouts begin",
      ]),
    );
    // No payout note while payouts are off; only the hold sentence for the undelivered weeks.
    expect(schedule.notes).toEqual([
      "New experts have 3 extra days added to each hold, until 30 days have passed since your first paid booking and you have earned ₹10,000.",
    ]);
  });

  it("below the minimum payout, an available line names no Tuesday and the note says why", () => {
    const now = "2027-01-13T14:20:00Z";
    const below = derive([row({ status: "READY", sharePaise: 20_000 })], now);
    expect(below.groups[0].lines[0]).toMatchObject({
      line: "Goes into a weekly payout once your available balance reaches ₹250.",
      expectedPayoutOn: null,
    });
    expect(below.notes).toEqual([
      "Weekly payouts start once your available balance reaches ₹250.",
    ]);
    expect(
      derive([row({ status: "READY", sharePaise: 25_000 })], now).notes,
    ).toEqual([]);
  });
});

describe("under the cap per payout", () => {
  it("each Tuesday takes the oldest earnings that fit and the rest waits a week", () => {
    // ₹3,000, ₹2,000 and ₹3,000 available, oldest first, under a ₹5,000 cap.
    const rows = [
      ready("a1", 300_000),
      ready("a2", 200_000),
      ready("a3", 300_000),
    ];
    expect(linesByBooking(rows, CAP)).toEqual({
      a1: [[300_000, ON_15_DEC]],
      a2: [[200_000, ON_15_DEC]],
      a3: [[300_000, ON_22_DEC]],
    });
    // With no cap the one payout takes all three.
    expect(linesByBooking(rows, null)).toEqual({
      a1: [[300_000, ON_15_DEC]],
      a2: [[200_000, ON_15_DEC]],
      a3: [[300_000, ON_15_DEC]],
    });
  });

  it("a payout never crosses the cap: ₹12,000 goes ₹4,000 a Tuesday, even inside one booking", () => {
    const six = ["a1", "a2", "a3", "a4", "a5", "a6"].map((id) =>
      ready(id, 200_000),
    );
    expect(linesByBooking(six, CAP)).toEqual({
      a1: [[200_000, ON_15_DEC]],
      a2: [[200_000, ON_15_DEC]],
      a3: [[200_000, ON_22_DEC]],
      a4: [[200_000, ON_22_DEC]],
      a5: [[200_000, ON_29_DEC]],
      a6: [[200_000, ON_29_DEC]],
    });
    // Six ₹2,000 seats of one class, read as one row.
    const seats = row({
      appointmentId: "class",
      status: "READY",
      sharePaise: 1_200_000,
      earnings: [1, 2, 3, 4, 5, 6].map((order) => ({
        order,
        netPaise: 200_000,
      })),
    });
    expect(linesByBooking([seats], CAP)).toEqual({
      class: [
        [400_000, ON_15_DEC],
        [400_000, ON_22_DEC],
        [400_000, ON_29_DEC],
      ],
    });
  });

  it("one earning above the cap names this Tuesday, as the batch mints it over the cap for a person to decide", () => {
    expect(linesByBooking([ready("a1", 600_000)], CAP)).toEqual({
      a1: [[600_000, ON_15_DEC]],
    });
  });

  it("money leaving its hold waits behind the remainder the cap carried", () => {
    // ₹3,000 and ₹3,000 available, then ₹3,000 leaving its hold on Thu 17 Dec.
    const rows = [
      ready("a1", 300_000),
      ready("a2", 300_000),
      row({
        appointmentId: "a3",
        status: "PENDING",
        holdUntilAt: "2026-12-17T10:00:00.000Z",
        sharePaise: 300_000,
      }),
    ];
    expect(linesByBooking(rows, CAP)).toEqual({
      a1: [[300_000, ON_15_DEC]],
      a2: [[300_000, ON_22_DEC]],
      a3: [
        [
          300_000,
          "Available on Thu 17 Dec. Goes into the weekly payout on Tue 29 Dec.",
        ],
      ],
    });
  });
});

it("renders the section with each line's state, amount and sentence", () => {
  const html = renderToStaticMarkup(
    <EarningsScheduleView
      batchPayoutsCreatedAt={[]}
      payoutBlocked={false}
      payoutsPaused={false}
      perPayoutCapPaise={null}
      read={{
        rows: mentorship({}).map((r) => ({
          ...r,
          startedOn: String(r.startedOn),
        })),
        livePayoutsEnabled: true,
      }}
      now={new Date("2027-01-10T10:00:00Z")}
    />,
  );
  expect(html).toContain("When you get paid");
  expect(html).toContain("Career mentorship");
  expect(html).toContain("6 Jan 2027");
  expect(html).toContain("₹2,400.00");
  expect(html).toContain(
    "Available on Wed 13 Jan. Goes into the weekly payout on Tue 19 Jan.",
  );
  expect(html).toContain("Not delivered yet");
  expect(html).toContain("Weekly payouts start once your available balance");
});

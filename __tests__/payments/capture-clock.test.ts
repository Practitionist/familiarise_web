/**
 * The evidence wait of a capture whose time no signed event proves yet. A ₹500 webinar seat's hold lapses at
 * 09:53 and the webinar starts at 10:00: an in-time capture happened by 10:00, so a door that decides late
 * waits until 10:15 for its signed event, whenever the payment started.
 */
import { describe, expect, it } from "vitest";
import type { Tx } from "@/lib/prisma";
import {
  captureClock,
  CaptureTimeUnknownError,
  type CaptureTimeEvidence,
} from "@/lib/payments/webhooks/capture-time";

const MIN = 60_000;
const TEN = Date.parse("2026-12-02T04:30:00Z");
const at = (minutesFromTen: number) => new Date(TEN + minutesFromTen * MIN);

/** A transaction whose inbox holds these stored events. */
const inbox = (events: object[] = []) =>
  ({
    webhookEvent: {
      findMany: async () => events.map((payload) => ({ payload })),
    },
  }) as unknown as Tx;

const signedCapture = (capturedAt: Date) => ({
  event: "payment.captured",
  created_at: Math.floor(capturedAt.getTime() / 1000),
});

/** The sale-close reading at `now` for a hold that lapsed at `holdEnds`, under `evidence`. */
async function paidAt(args: {
  now: Date;
  holdEnds?: Date;
  evidence: CaptureTimeEvidence;
  stored?: object[];
}) {
  const clock = await captureClock(inbox(args.stored), {
    evidence: args.evidence,
    expiresAt: args.holdEnds ?? at(-7),
    now: args.now,
    orderId: "order_capture_clock",
    gatewayPaymentId: "pay_capture_clock",
    paymentCreatedAt: at(-22),
  });
  return {
    paidInsideHold: clock.paidInsideHold,
    paidAt: () => clock.paidAt(at(0)),
  };
}

const lateDecider = (startedMinutes: number): CaptureTimeEvidence => ({
  kind: "payment_started",
  at: at(startedMinutes),
  decidesLate: true,
});

describe("captureClock's evidence wait on a lapsed hold paid across the sale close", () => {
  it.each([
    ["at 10:02", 2],
    ["at 10:14:59", 15 - 1 / 60],
  ])(
    "does not decide %s, though the payment started at 09:40",
    async (_label, nowMinutes) => {
      const clock = await paidAt({
        now: at(nowMinutes),
        evidence: lateDecider(-20),
      });

      expect(clock.paidAt).toThrow(CaptureTimeUnknownError);
    },
  );

  it("decides late at 10:15, 15 minutes after the sale closed", async () => {
    const clock = await paidAt({ now: at(15), evidence: lateDecider(-20) });

    expect(clock.paidAt()).toEqual(at(15));
  });

  it("waits from the hold's end when it lapses after the sale closed", async () => {
    const holdEnds = at(5);
    const before = await paidAt({
      now: at(20 - 1 / 60),
      holdEnds,
      evidence: lateDecider(-5),
    });
    const after = await paidAt({
      now: at(20),
      holdEnds,
      evidence: lateDecider(-5),
    });

    expect(before.paidAt).toThrow(CaptureTimeUnknownError);
    expect(after.paidAt()).toEqual(at(20));
  });

  it("never decides late for a door that does not", async () => {
    const clock = await paidAt({
      now: at(60),
      evidence: { kind: "payment_started", at: at(-20) },
    });

    expect(clock.paidAt).toThrow(CaptureTimeUnknownError);
  });

  it.each([
    ["inside the hold at 09:49", -11, true, at(-11)],
    ["after the start at 10:01", 1, false, at(1)],
  ])(
    "decides at once inside the wait from a stored signed capture %s",
    async (_label, capturedMinutes, insideHold, judgedAt) => {
      const clock = await paidAt({
        now: at(2),
        evidence: lateDecider(-20),
        stored: [signedCapture(at(capturedMinutes))],
      });

      expect(clock.paidInsideHold).toBe(insideHold);
      expect(clock.paidAt()).toEqual(judgedAt);
    },
  );
});

describe("captureClock on a payment started after the sale close, under a hold ending at 10:10", () => {
  const holdEnds = at(10);

  it.each([
    ["at 10:11", 11],
    ["at 10:24:59", 25 - 1 / 60],
  ])(
    "waits %s when it started at 10:01, inside the hold",
    async (_label, nowMinutes) => {
      const clock = await paidAt({
        now: at(nowMinutes),
        holdEnds,
        evidence: lateDecider(1),
      });

      expect(clock.paidAt).toThrow(CaptureTimeUnknownError);
    },
  );

  it("decides late at 10:25 when it started at 10:01", async () => {
    const clock = await paidAt({
      now: at(25),
      holdEnds,
      evidence: lateDecider(1),
    });

    expect(clock.paidAt()).toEqual(at(25));
  });

  it("waits when it started at the hold's last instant", async () => {
    const clock = await paidAt({
      now: at(11),
      holdEnds,
      evidence: lateDecider(10),
    });

    expect(clock.paidAt).toThrow(CaptureTimeUnknownError);
  });

  it("decides late at once on its start when it started at 10:11, after both", async () => {
    const clock = await paidAt({
      now: at(12),
      holdEnds,
      evidence: { kind: "payment_started", at: at(11) },
    });

    expect(clock.paidAt()).toEqual(at(11));
  });

  it("takes a stored signed 10:02 capture as inside the hold", async () => {
    const clock = await paidAt({
      now: at(11),
      holdEnds,
      evidence: lateDecider(1),
      stored: [signedCapture(at(2))],
    });

    expect(clock.paidInsideHold).toBe(true);
  });
});

// @vitest-environment node
/** Who bears a refund on the shares: the expert's own miss takes pay back; a platform problem leaves pay the bank already had. */
import { describe, expect, it } from "vitest";

import {
  type SessionMiss,
  type ReversibleShare,
  splitReversal,
} from "@/lib/payments/payouts/kept-pay";

const SHARE = 120_000;
const day = (n: number) => new Date(Date.UTC(2027, 0, n));
/** Four sessions' shares, the first `sent` of them at the bank on day 10. */
const shares = (sent: number): ReversibleShare[] =>
  [0, 1, 2, 3].map((k) => ({
    id: `s${k}`,
    payee: "expert-1",
    cycleOrdinal: k,
    expertSharePaise: SHARE,
    refundedSharePaise: 0,
    status: k < sent ? "PAID" : "PENDING",
    holdUntilAt: k < sent ? day(9) : null,
    sentAt: k < sent ? day(10) : null,
  }));
/** Session 1, ruled lost on day 12. */
type Miss = Omit<SessionMiss, "names">;
const first: Miss = {
  byPlatform: true,
  voidedAt: day(12),
  sessionsSold: 4,
  heldBefore: 0,
};
const split = (
  rows: ReversibleShare[],
  miss: Miss | null,
  kept: Parameters<typeof splitReversal>[3] = [],
) => {
  const { take, keep } = splitReversal(rows, () => SHARE, miss, kept);
  return { take: Object.fromEntries(take), keep: Object.fromEntries(keep) };
};

describe("one session's share of a refund", () => {
  it.each([
    [
      "no platform problem: the newest unsent share",
      1,
      null,
      { s3: SHARE },
      {},
    ],
    ["no platform problem, all sent: the newest", 4, null, { s3: SHARE }, {}],
    ["a platform problem after its pay was sent", 1, first, {}, { s0: SHARE }],
    ["a platform problem before any pay was sent", 0, first, { s3: SHARE }, {}],
    [
      "a platform problem on a session whose own pay waits",
      1,
      { ...first, heldBefore: 1 },
      { s3: SHARE },
      {},
    ],
  ] as const)("%s", (_why, sent, miss, take, keep) => {
    expect(split(shares(sent), miss)).toEqual({ take, keep });
  });

  it("pay sent only after the ruling was for another session", () => {
    const rows = shares(1).map((r) => ({ ...r, sentAt: r.sentAt && day(20) }));
    expect(split(rows, first)).toEqual({ take: { s3: SHARE }, keep: {} });
  });

  it("the expert's own miss takes the newest unsent share", () => {
    expect(split(shares(1), { ...first, byPlatform: false })).toEqual({
      take: { s3: SHARE },
      keep: {},
    });
  });

  it.each([
    ["had paid this session: its share gives first", first, { s0: SHARE }],
    [
      "had not paid this session: the newest gives",
      { ...first, heldBefore: 1 },
      { s3: SHARE },
    ],
  ] as const)("a payout since marked failed %s", (_why, miss, take) => {
    const rows = shares(1).map((r) => ({
      ...r,
      status: "PENDING",
      sentAt: null,
      failedPayout: r.sentAt && { id: "payout-1", sentAt: r.sentAt },
    }));
    expect(split(rows, miss)).toEqual({ take, keep: {} });
  });

  it("the second part of one session's refund stays on the share its first part was left on", () => {
    const kept = [
      { paymentId: "p", name: "goodwill:x", shareId: "s1", paise: 40_000 },
    ];
    const { take, keep } = splitReversal(
      shares(2),
      () => SHARE,
      { ...first, heldBefore: 1 },
      kept,
      new Map([["s1", 40_000]]),
    );
    expect(take.size).toBe(0);
    expect(Object.fromEntries(keep)).toEqual({ s1: 80_000 });
  });

  it("a share already kept is not asked for again", () => {
    const kept = [{ paymentId: "p", name: "r1", shareId: "s0", paise: SHARE }];
    expect(split(shares(1), null, kept)).toEqual({ take: {}, keep: {} });
  });

  it("a whole booking's one share is kept whole once sent, and taken back while it is not", () => {
    const [row] = shares(1);
    const whole = { ...row, cycleOrdinal: null };
    expect(split([whole], first)).toEqual({ take: {}, keep: { s0: SHARE } });
    expect(split([{ ...whole, status: "READY", sentAt: null }], first)).toEqual(
      { take: { s0: SHARE }, keep: {} },
    );
  });

  it("a full refund takes the other three shares and nothing from the newest, which the platform bears whole", () => {
    const kept = [{ paymentId: "p", name: "r1", shareId: "s3", paise: SHARE }];
    const { take, keep } = splitReversal(
      shares(4),
      () => 4 * SHARE,
      null,
      kept,
    );
    expect(Object.fromEntries(take)).toEqual({
      s0: SHARE,
      s1: SHARE,
      s2: SHARE,
    });
    expect(keep.size).toBe(0);
  });

  it("a second platform problem is never put on a share already borne whole", () => {
    const kept = [{ paymentId: "p", name: "r1", shareId: "s3", paise: SHARE }];
    const { take, keep } = splitReversal(
      shares(4),
      () => 2 * SHARE,
      { ...first, heldBefore: 2 },
      kept,
    );
    expect(take.size).toBe(0);
    expect(Object.fromEntries(keep)).toEqual({ s2: SHARE });
  });
});

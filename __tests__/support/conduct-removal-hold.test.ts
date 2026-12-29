/**
 * @vitest-environment node
 */

/**
 * A conduct removal holds the seat's earnings once per case: a free seat holds
 * nothing, and a removal that joins a case already holding the payment logs no second hold.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
const mockHold = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      expertEarningIds: ["earning-1"],
      orgEarningIds: [],
      cancelledPayoutIds: [],
    };
  }),
);
vi.mock("../../lib/support/case-holds", async () => ({
  ...(await vi.importActual<typeof import("../../lib/support/case-holds")>(
    "../../lib/support/case-holds",
  )),
  holdPaymentForCase: (...args: unknown[]) => mockHold(...args),
}));

import type { Tx } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { holdSeatEarningsTx } from "@/lib/support/conduct-removal-case";

const NOW = new Date("2026-11-19T10:00:00.000Z");

function txFor(opts: {
  payment: {
    amountPaise: number;
    originalAmountPaise: number;
    paymentIntent: string;
  };
  holdEvents: { kind: "HOLD_APPLIED" | "HOLD_RELEASED" }[];
}) {
  const events: unknown[] = [];
  const messages: { body: string; isInternal: boolean }[] = [];
  const tx = {
    supportCase: { update: async () => ({ messageSeq: 3 }) },
    supportCaseMessage: {
      create: async (args: { data: { body: string; isInternal: boolean } }) => {
        messages.push(args.data);
        return {};
      },
    },
    payment: {
      findFirst: async () => ({
        id: "pay-1",
        refundOwedKey: null,
        ...opts.payment,
      }),
    },
    supportCaseEvent: {
      findMany: async () =>
        opts.holdEvents.map((e, i) => ({
          id: `ev-${i}`,
          caseId: "case-1",
          kind: e.kind,
          toValue: "pay-1",
          note: null,
          createdAt: NOW,
        })),
      create: async (args: { data: unknown }) => {
        events.push(args.data);
        return {};
      },
    },
  } as unknown as Tx;
  return { tx, events, messages };
}

const hold = (tx: Tx) =>
  holdSeatEarningsTx(tx, {
    appointmentId: "appt-1",
    userId: "learner-1",
    caseId: "case-1",
    now: NOW,
  });
const PAID = {
  amountPaise: 100_000,
  originalAmountPaise: 100_000,
  paymentIntent: "order_1",
};

beforeEach(() => mockHold.mockClear());

it("holds a paid seat's earnings and logs the hold once", async () => {
  const { tx, events } = txFor({ payment: PAID, holdEvents: [] });
  await expect(hold(tx)).resolves.toBe(true);
  expect(mockHold).toHaveBeenCalledTimes(1);
  expect(events).toEqual([
    expect.objectContaining({ kind: "HOLD_APPLIED", toValue: "pay-1" }),
  ]);
});

it("a removal joining a case that already holds the payment logs no second hold", async () => {
  const { tx, events } = txFor({
    payment: PAID,
    holdEvents: [{ kind: "HOLD_APPLIED" }],
  });
  await expect(hold(tx)).resolves.toBe(true);
  expect(events).toEqual([]);
});

it("a free seat has no earnings to hold, so nothing is held or logged", async () => {
  const { tx, events } = txFor({
    payment: {
      amountPaise: 0,
      originalAmountPaise: 0,
      paymentIntent: "free_1",
    },
    holdEvents: [],
  });
  await expect(hold(tx)).resolves.toBe(false);
  expect(mockHold).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});

it("a joined removal whose new hold is refused still reports the hold the case already has", async () => {
  mockHold.mockRejectedValueOnce(
    new OpsRefusal(
      "PAYOUT_IN_FLIGHT",
      "This pay is in a payout that went to the bank, or may have.",
    ),
  );
  const { tx, events, messages } = txFor({
    payment: PAID,
    holdEvents: [{ kind: "HOLD_APPLIED" }],
  });
  await expect(hold(tx)).resolves.toBe(true);
  expect(events).toEqual([]);
  expect(messages).toEqual([
    expect.objectContaining({
      isInternal: true,
      body: expect.stringContaining(
        "Earnings hold not placed (PAYOUT_IN_FLIGHT)",
      ),
    }),
  ]);
});

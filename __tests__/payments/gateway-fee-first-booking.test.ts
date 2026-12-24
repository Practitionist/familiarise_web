/**
 * @vitest-environment node
 */

// Invariant: the first fee journal booked for a capture stands. A later writer with other
// figures (the webhook after the settlement job, or the loser of an insert race) posts nothing.

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("@/lib/observability/report", () => ({
  noteReportedFault: vi.fn(),
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

import {
  gatewayFeeKey,
  postGatewayFee,
} from "@/lib/payments/ledger/gateway-fee";
import { ledgerAccountId } from "@/lib/payments/ledger/post";
import type { PrismaLike } from "@/lib/prisma";

/** The settlement job's booking from the report line: fee ₹23.60, of which GST ₹3.60. */
const booked = {
  id: "ltxn_fee",
  kind: "GATEWAY_FEE",
  paymentId: null,
  invoiceId: null,
  payoutId: null,
  entries: [
    {
      accountId: ledgerAccountId({ kind: "GATEWAY_FEE" }),
      direction: "DEBIT",
      amountPaise: BigInt(2_000),
    },
    {
      accountId: ledgerAccountId({ kind: "GST_INPUT_CREDIT" }),
      direction: "DEBIT",
      amountPaise: BigInt(360),
    },
    {
      accountId: ledgerAccountId({ kind: "GATEWAY_CLEARING" }),
      direction: "CREDIT",
      amountPaise: BigInt(2_360),
    },
  ],
};

function dbWith(findUnique: Mock, create?: Mock) {
  const insert =
    create ??
    vi.fn(async function () {
      return { id: "ltxn_new" };
    });
  const db = {
    ledgerAccount: {
      createMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    ledgerTransaction: { findUnique, create: insert },
  } as unknown as PrismaLike;
  return { db, create: insert };
}

const PAY = "pay_fee_1";

/** Nothing is visible until this writer's insert loses; then the winner's journal is. */
function racedDb(violation: Error) {
  const create = vi.fn().mockRejectedValue(violation);
  const findUnique = vi.fn(async () =>
    create.mock.calls.length > 0 ? booked : null,
  );
  return dbWith(findUnique, create);
}

beforeEach(() => vi.clearAllMocks());

it("posts the fee when none is booked", async () => {
  const { db, create } = dbWith(vi.fn(async () => null));

  await expect(
    postGatewayFee(db, {
      gatewayPaymentId: PAY,
      feePaise: 2_360,
      taxPaise: 360,
    }),
  ).resolves.toEqual({ created: true, bookedFeePaise: 2_360 });
  expect(create).toHaveBeenCalledTimes(1);
});

it.each([
  ["the same figures", 2_360, 360],
  ["a different fee and tax", 4_720, 720],
  ["the same fee split differently", 2_360, 359],
])(
  "a fee already booked stands when a later writer holds %s: nothing is posted",
  async (_label, feePaise, taxPaise) => {
    const findUnique = vi.fn(async () => booked);
    const { db, create } = dbWith(findUnique);

    await expect(
      postGatewayFee(db, { gatewayPaymentId: PAY, feePaise, taxPaise }),
    ).resolves.toEqual({ created: false, bookedFeePaise: 2_360 });
    expect(create).not.toHaveBeenCalled();
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { idempotencyKey: gatewayFeeKey(PAY) },
      }),
    );
  },
);

it("the loser of an insert race with different figures leaves the winner's booking standing", async () => {
  const violation = Object.assign(new Error("Unique constraint failed"), {
    code: "P2002",
  });
  const { db } = racedDb(violation);

  await expect(
    postGatewayFee(db, {
      gatewayPaymentId: PAY,
      feePaise: 4_720,
      taxPaise: 720,
    }),
  ).resolves.toEqual({ created: false, bookedFeePaise: 2_360 });
});

it("the loser of an insert race with the same figures is a quiet no-op", async () => {
  const violation = Object.assign(new Error("Unique constraint failed"), {
    code: "P2002",
  });
  const { db } = racedDb(violation);

  await expect(
    postGatewayFee(db, {
      gatewayPaymentId: PAY,
      feePaise: 2_360,
      taxPaise: 360,
    }),
  ).resolves.toEqual({ created: false, bookedFeePaise: 2_360 });
});

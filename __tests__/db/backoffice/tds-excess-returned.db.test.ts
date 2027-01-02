/**
 * An expert's refunds bring their year back under the 194-O limit, so the next payout gives back the tax withheld
 * too much. On Postgres, through the real completion: the return draft and the TDS tab credit that payout in full.
 */
import { describe, expect, it, vi } from "vitest";
import "../booking/harness-payout-mock-setup";
import { randomUUID } from "node:crypto";
import { seedHost } from "../booking/harness";
import { openPayoutControlsForSuite } from "../booking/harness-payout-controls";
import {
  deliverCompletion,
  deliverFailure,
} from "../booking/harness-payout-failures";
import { payoutDoublesForSuite } from "../booking/harness-payout-mocks";

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: async (o: {
    storagePath: string;
    body: Buffer;
  }) => {
    stored.set(o.storagePath, o.body.toString("utf8"));
  },
  readPrivateFinanceObject: async () => null,
}));

import { runTdsReturnDraftExport } from "../../../jobs/compliance/tds-26q-draft-export";
import { readTdsQuarter } from "../../../lib/backoffice/tds-quarter";
import {
  getIndianFinancialYear,
  getIndianFYQuarter,
} from "../../../lib/payments/tax/tds-service";
import prisma from "../../../lib/prisma";

openPayoutControlsForSuite();
payoutDoublesForSuite();

const PERIOD = {
  financialYear: getIndianFinancialYear(),
  quarter: getIndianFYQuarter(),
};
/** 0.1 % of the ₹5,05,000 an expert had been paid in the year when they passed ₹5,00,000. */
const EXCESS = 50_500;

/** A payout on its way that withholds `tdsPaise` or gives `creditPaise` back. */
async function onItsWay(
  expertProfileId: string,
  amountPaise: number,
  tax: { tdsPaise?: number; creditPaise?: number },
) {
  const { tdsPaise = 0, creditPaise = 0 } = tax;
  const providerPayoutId = `pout_${randomUUID()}`;
  await prisma.expertPayout.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId,
      amountPaise,
      tdsAmountPaise: tdsPaise,
      tdsCreditPaise: creditPaise,
      tdsRateAppliedBps: 10,
      tdsDeductedAt: new Date(),
      netAmountPaise: amountPaise - tdsPaise + creditPaise,
      status: "PROCESSING",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_${randomUUID()}`,
    },
  });
  return providerPayoutId;
}

describe("a payout that gives back tax withheld too much", () => {
  it("is credited in full, and its return files as a reversal", async () => {
    const { expertProfileId, userId } = await seedHost();
    const name = `Deductee ${randomUUID()}`;
    await prisma.user.update({ where: { id: userId }, data: { name } });
    const shown = async () => {
      const { rows } = await readTdsQuarter({
        ...PERIOD,
        q: name,
        showEmail: false,
      });
      const { storagePath } = await runTdsReturnDraftExport(PERIOD);
      return {
        tab: rows.map((row) => [row.creditedPaise, row.tdsPaise]),
        draft: (stored.get(storagePath) ?? "")
          .split("\n")
          .map((line) => line.split(","))
          .filter((cells) => cells[2] === name)
          .map((cells) => [Number(cells[5]), Number(cells[6])]),
      };
    };

    await deliverCompletion(
      await onItsWay(expertProfileId, 700_000, { tdsPaise: EXCESS }),
    );
    const returned = await onItsWay(expertProfileId, 2_000_000, {
      creditPaise: EXCESS,
    });
    await deliverCompletion(returned);
    expect(await shown()).toEqual({
      tab: [[2_700_000, 0]],
      draft: [
        [2_700_000, EXCESS],
        [0, -EXCESS],
      ],
    });

    // The bank hands the payout back: it credited nothing, and the tax it gave back is withheld again.
    await deliverFailure(returned, { code: null }, "reversed");
    expect((await shown()).tab).toEqual([[700_000, EXCESS]]);
  }, 60_000);
});

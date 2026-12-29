/**
 * A member's unpaid ₹600 on a ₹3,000 booking, on real Postgres: whoever owes it at
 * the moment, the books say so once, however often the charge fails and is tried
 * again, whether the session was booked at checkout or scheduled later.
 */
import { describe, expect, it } from "vitest";

import "./harness-overage-door";
import { readWalletDebt } from "../../../lib/payments/ledger/wallet-debt";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  BASE,
  CARVED,
  SEAT,
  seedCarvedSeat,
  seedJournalledSeat,
  seedLaterCarvedSeat,
  type CarvedSeat,
} from "../booking/harness-overage";
import {
  booksOf,
  fail,
  findingsOf,
  pay,
  refund,
  retry,
} from "./harness-member-charge";

runAsRegisteredPlatform();

const chargeOf = async (seat: CarvedSeat) =>
  (
    await prisma.overageEvent.findUniqueOrThrow({
      where: { id: seat.eventId },
      select: { chargeStatus: true },
    })
  ).chargeStatus;

const HELD = { org: CARVED, discount: BASE, fee: -SEAT };
const ON_ORG = { org: SEAT, discount: 0, fee: -SEAT };

describe.each([
  ["booked at checkout", seedJournalledSeat],
  ["scheduled after the booking was journalled", seedLaterCarvedSeat],
])("the session was %s", (_when, seed) => {
  it.each(["INVOICE_ACCRUAL", "WALLET"] as const)(
    "the base is owed once through every failure and retry (%s)",
    async (rail) => {
      const seat = await seed(rail);
      expect(await booksOf(seat)).toEqual(HELD);
      for (let attempt = 0; attempt < 3; attempt++) {
        await fail(seat);
        expect(await chargeOf(seat)).toBe("FAILED");
        expect(await booksOf(seat)).toEqual(ON_ORG);
        await retry(seat);
        expect(await booksOf(seat)).toEqual(HELD);
      }
      await fail(seat);
      await pay(seat);
      expect(await chargeOf(seat)).toBe("CHARGED");
      // The member's ₹600 repays what the platform put in for it.
      expect(await booksOf(seat)).toEqual({
        org: CARVED,
        discount: 0,
        fee: -SEAT,
      });
      expect(await findingsOf(seat)).toEqual([]);
    },
    60_000,
  );

  it.each(["INVOICE_ACCRUAL", "WALLET"] as const)(
    "a refund of the whole booking leaves nothing behind (%s)",
    async (rail) => {
      const seat = await seed(rail);
      await fail(seat);
      await refund(seat, SEAT / 3);
      expect((await booksOf(seat)).org).toBe(SEAT - SEAT / 3);
      await refund(seat, SEAT - SEAT / 3);
      expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
    },
  );
});

it("a booking whose journal has not posted yet takes no line of its own: that journal counts the leg", async () => {
  const seat = await seedCarvedSeat("INVOICE_ACCRUAL");
  await fail(seat);
  await retry(seat);
  expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
});

it("the invoice asks for exactly what the books say is owed", async () => {
  const seat = await seedJournalledSeat("INVOICE_ACCRUAL");
  await prisma.organizationTaxInfo.create({
    data: { organizationId: seat.orgId, gstStateCode: "29" },
  });
  await fail(seat);
  const { totalPaise } = await rollupOrgInvoiceAccruals({
    organizationId: seat.orgId,
  });
  expect((await booksOf(seat)).org).toBe(totalPaise);
});

it("a wallet that ran short once and can pay the next time owes nothing twice", async () => {
  const seat = await seedJournalledSeat("WALLET");
  const setBalance = (paise: number) =>
    prisma.billingAccount.update({
      where: { id: seat.billingAccountId },
      data: { walletBalancePaise: paise },
    });
  const wallet = async () => ({
    balance: Number(
      (
        await prisma.billingAccount.findUniqueOrThrow({
          where: { id: seat.billingAccountId },
          select: { walletBalancePaise: true },
        })
      ).walletBalancePaise,
    ),
    shortfall: (await readWalletDebt(prisma, seat.orgId)).totalPaise,
  });

  await setBalance(20_000);
  await fail(seat);
  expect(await wallet()).toEqual({ balance: 0, shortfall: 40_000 });
  await retry(seat);
  expect(await wallet()).toEqual({ balance: 20_000, shortfall: 0 });

  await setBalance(100_000);
  await fail(seat);
  expect(await wallet()).toEqual({ balance: 40_000, shortfall: 0 });
  await pay(seat);
  expect(await wallet()).toEqual({ balance: 100_000, shortfall: 0 });
});

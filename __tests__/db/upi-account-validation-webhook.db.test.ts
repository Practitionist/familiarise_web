/**
 * A signed `fund_account.validation.completed` for a UPI account, through the real webhook route on Postgres: it
 * records the answer for the account it names on either rail (an expert's typed UPI id whose name matches the
 * confirmed PAN name waits for a person, since a typed id proves no control) and leaves its stored event
 * processed with no error.
 */
import { expect, it } from "vitest";
import "./booking/harness-capture-doors";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";
import {
  deliverSigned,
  gatewayId,
  signWebhooksWithSuiteSecret,
} from "./booking/harness-webhook";

signWebhooksWithSuiteSecret();

/** Delivers RazorpayX's confirmation of a UPI fund account and answers the stored event. */
async function deliverUpiConfirmed(
  fundAccountId: string,
  referenceId: string,
  validationId = gatewayId("fav"),
) {
  await deliverSigned({
    entity: "event",
    account_id: "acc_dbtier",
    event: "fund_account.validation.completed",
    contains: ["fund_account.validation"],
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      "fund_account.validation": {
        entity: {
          id: validationId,
          entity: "fund_account.validation",
          status: "completed",
          reference_id: referenceId,
          fund_account: {
            id: fundAccountId,
            account_type: "vpa",
            vpa: { address: "asha@upi" },
          },
          validation_results: {
            account_status: "active",
            registered_name: "Asha Rao",
          },
        },
      },
    },
  });
  return prisma.webhookEvent.findFirstOrThrow({
    where: { eventId: { contains: `:${validationId}:` } },
    select: { isProcessed: true, error: true },
  });
}

it("records the answer for an expert's typed UPI account held in the name on their confirmed PAN", async () => {
  const host = await seedHost();
  await prisma.expertTaxInfo.create({
    data: {
      expertProfileId: host.expertProfileId,
      panLast4: "234F",
      panHolderName: "Asha Rao",
      isPanVerified: true,
    },
  });
  // The account waits on the validation the UPI id check started.
  const validationId = gatewayId("fav");
  const account = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "UPI",
      razorpayFundAccId: gatewayId("fa"),
      pendingValidationId: validationId,
    },
  });

  const event = await deliverUpiConfirmed(
    account.razorpayFundAccId ?? "",
    host.expertProfileId,
    validationId,
  );

  expect(event).toEqual({ isProcessed: true, error: null });
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({ where: { id: account.id } }),
  ).toMatchObject({
    isVerified: false,
    nameCheck: "NEEDS_REVIEW",
    nameMatchScore: 100,
    bankRegisteredName: "Asha Rao",
    upiId: "asha@upi",
  });
});

it("verifies an organisation's UPI account", async () => {
  const org = await prisma.organization.create({
    data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
  });
  const validationId = gatewayId("fav");
  const account = await prisma.organizationPayoutAccount.create({
    data: {
      organizationId: org.id,
      accountHolderName: "Host org",
      accountNumberLast4: "4321",
      bankName: "Test Bank",
      razorpayFundAccountId: gatewayId("fa"),
      pendingValidationId: validationId,
    },
  });

  const event = await deliverUpiConfirmed(
    account.razorpayFundAccountId ?? "",
    account.id,
    validationId,
  );

  expect(event).toEqual({ isProcessed: true, error: null });
  expect(
    await prisma.organizationPayoutAccount.findUniqueOrThrow({
      where: { id: account.id },
    }),
  ).toMatchObject({ status: "VERIFIED", verifiedAt: expect.any(Date) });
});

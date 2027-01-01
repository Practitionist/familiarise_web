/**
 * Every buyer is taxed as a buyer in India: a profile country, a geo header and a valid Letter of Undertaking change
 * nothing. Unregistered, a ₹1,000 consultation is charged ₹1,000; registered, ₹1,180. Its tax invoice then splits
 * the ₹180 by the buyer's state against the supplier's Haryana (06).
 */
import { afterEach, expect, it, vi } from "vitest";
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import { signedInConsultationBody } from "./harness-checkout-route";
import {
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).consentGrantedMock(),
);

import { POST as checkout } from "../../../app/api/checkout/route";
import { mintConsumerInvoice } from "../../../lib/payments/billing/consumer-invoice";
import { runOnRealMoney } from "../../fixtures/gst-registered";

runOnRealMoney();

const TAX_ENV = {
  PLATFORM_GSTIN: "06AAFCF1234Q1ZN",
  PLATFORM_LUT_NUMBER: "AD060326000001A",
  PLATFORM_LUT_VALID_TILL: "2099-03-31",
} as const;
const prior = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(TAX_ENV)) {
    if (prior[key] === undefined) delete process.env[key];
    else process.env[key] = prior[key];
  }
});

/** A buyer whose profile and request both name the United States checks out a ₹1,000 consultation. */
async function checkoutFromAbroad(stateCode: string) {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Domestic tax consultation");
  await prisma.consultationPlan.update({
    where: { id: plan.id },
    data: { pricePaise: BigInt(100_000) },
  });
  const buyer = await seedBuyer();
  await prisma.user.update({
    where: { id: buyer.userId },
    data: { country: "US" },
  });
  const body = await signedInConsultationBody(
    host,
    buyer,
    plan.id,
    futureAt(5, 11),
    `domestic-${randomUUID()}`,
  );
  const res = await checkout(
    new NextRequest("http://localhost/api/checkout", {
      method: "POST",
      body: JSON.stringify({ ...body, consumerStateCode: stateCode }),
      headers: { "Content-Type": "application/json", "cf-ipcountry": "US" },
    }),
  );
  expect(res.status).toBe(200);
  return prisma.payment.findFirstOrThrow({
    where: { clientIdempotencyKey: body.clientIdempotencyKey },
    select: {
      id: true,
      amountPaise: true,
      taxAmountPaise: true,
      buyerCountry: true,
      isInternational: true,
      gstRegime: true,
    },
  });
}

it("charges no GST while the platform is unregistered", async () => {
  delete process.env.PLATFORM_GSTIN;

  expect(await checkoutFromAbroad("29")).toMatchObject({
    amountPaise: 100_000,
    taxAmountPaise: 0,
    buyerCountry: "IN",
    isInternational: false,
    gstRegime: "UNREGISTERED",
  });
}, 60_000);

it.each([
  ["Karnataka", "29", { igstPaise: 18_000, cgstPaise: 0, sgstPaise: 0 }],
  ["Haryana", "06", { igstPaise: 0, cgstPaise: 9_000, sgstPaise: 9_000 }],
])(
  "charges 18% once registered, and the invoice of a buyer in %s splits it by state",
  async (_name, stateCode, heads) => {
    Object.assign(process.env, TAX_ENV);

    const payment = await checkoutFromAbroad(stateCode);

    expect(payment).toMatchObject({
      amountPaise: 118_000,
      taxAmountPaise: 18_000,
      buyerCountry: "IN",
      isInternational: false,
      gstRegime: "REGISTERED",
    });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { paymentStatus: "SUCCEEDED", capturedAt: new Date() },
    });
    const { consumerInvoiceId } = await prisma.$transaction((tx) =>
      mintConsumerInvoice(tx, { paymentId: payment.id }),
    );
    expect(
      await prisma.consumerInvoice.findUniqueOrThrow({
        where: { id: consumerInvoiceId ?? "" },
        select: {
          igstPaise: true,
          cgstPaise: true,
          sgstPaise: true,
          placeOfSupply: true,
        },
      }),
    ).toMatchObject({ ...heads, placeOfSupply: stateCode });
  },
  60_000,
);

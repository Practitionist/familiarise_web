/**
 * A paid checkout through the route records no display currency and no
 * exchange rate on its Payment, even when a stale page still sends one.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  postCheckout,
  signedInConsultationBody,
} from "./harness-checkout-route";
import {
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);

import { POST as checkout } from "../../../app/api/checkout/route";

it("a checkout body with displayCurrency writes an INR payment with neither audit column", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "INR-only consultation");
  const buyer = await seedBuyer();
  const body = await signedInConsultationBody(
    host,
    buyer,
    plan.id,
    futureAt(5, 11),
    `inr-${randomUUID()}`,
  );

  const res = await postCheckout(checkout, { ...body, displayCurrency: "USD" });

  expect(res.status).toBe(200);
  const payment = await prisma.payment.findFirstOrThrow({
    where: { clientIdempotencyKey: body.clientIdempotencyKey },
    select: {
      currency: true,
      paymentStatus: true,
      displayCurrencyAtCheckout: true,
      exchangeRateAtCheckout: true,
    },
  });
  expect(payment).toMatchObject({
    currency: "INR",
    paymentStatus: "PENDING",
    displayCurrencyAtCheckout: null,
    exchangeRateAtCheckout: null,
  });
});

/**
 * A paid checkout through the route mints an INR gateway order, even when a
 * stale page still sends a display currency. The Payment row stores none.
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
import { createPaymentIntent } from "../../../lib/payments/index";

it("a checkout body with displayCurrency mints an INR order", async () => {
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
      paymentStatus: true,
    },
  });
  expect(payment).toMatchObject({ paymentStatus: "PENDING" });
  expect(jest.mocked(createPaymentIntent).mock.calls[0][0]).toMatchObject({
    currency: "INR",
  });
});

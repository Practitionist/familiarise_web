/**
 * A paid checkout through the route mints an INR gateway order, even when a
 * stale page still sends a display currency. The Payment row stores none.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  postCheckout,
  signedInConsultationBody,
} from "./harness-checkout-route.vt";
import {
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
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
  expect(
    vi.mocked(createPaymentIntent, { deep: true }).mock.calls[0][0],
  ).toMatchObject({
    currency: "INR",
  });
});

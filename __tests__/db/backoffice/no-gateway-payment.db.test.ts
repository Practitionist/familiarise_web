/**
 * What staff read of a booking no gateway charged (a free plan, credits or an
 * organisation paid): the person's payments, the trace and the payments file
 * all say "No gateway", though the row names the default gateway.
 */
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { readEntityTrace } from "@/lib/backoffice/entity-trace";
import { readUser360Section } from "@/lib/backoffice/user-360";
import { paymentGatewayLabel } from "@/lib/labels/money-labels";
import prisma from "@/lib/prisma";

import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";
import { seedUser } from "../seed";

const viewer = vi.hoisted(() => ({ id: "", role: "ADMIN" }));
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({ session: { user: viewer } }),
}));

import { GET as paymentsList } from "@/app/api/admin/payments/route";

it.each([
  ["NONE", "No gateway"],
  ["UPI", "Razorpay"],
] as const)("a payment by %s reads %s", async (paymentMethod, words) => {
  viewer.id = (await seedUser("ADMIN")).userId;
  const startsAt = futureAt(2, 9);
  const learner = await seedLearner();
  const { payment } = await seedOneToOne(
    "consultation",
    await seedHost(),
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  if (!payment) throw new Error("seed made no payment");
  await prisma.payment.update({
    where: { id: payment.id },
    data: { paymentMethod },
  });

  const person = await readUser360Section(learner.userId, "payments");
  expect(person?.rows.map(paymentGatewayLabel)).toEqual([words]);

  const trace = await readEntityTrace({
    kind: "payment",
    id: payment.id,
    viewer: { userId: viewer.id, role: "ADMIN", seesSystemEvents: false },
  });
  const created = trace?.rows.find((row) => row.status === "Created");
  expect(created?.detail).toContain(words);

  const file = await paymentsList(
    new NextRequest(
      `http://localhost/api/admin/payments?format=csv&search=${payment.paymentIntent}`,
    ),
  );
  const [header, line] = (await file.text()).split("\r\n");
  const column = header
    .split(",")
    .findIndex((name) => name.includes("Gateway"));
  expect(line.split(",")[column]).toContain(words);
});

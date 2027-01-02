/**
 * Import first in a suite about refunds Razorpay can't finish: it registers a fake Razorpay (its refund endpoint over
 * HTTP and its refund read) and an admin at the desk. The bells and emails are the rows our own code stages.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, vi } from "vitest";

vi.unmock("../../../lib/payments/operations/booking-refund");

type Answer =
  | { refuses: string }
  | {
      status: string;
      reference?: Record<string, string>;
      /** The gateway took it, but its answer never arrives. */
      lost?: boolean;
    };

/** How the gateway answers, what it was sent, and what it says of each refund when asked again. */
const gatewayState = vi.hoisted(() => ({
  answer: { status: "processed" } as unknown,
  sent: [] as { key: string; speed: unknown; amount: number }[],
  refunds: new Map<string, { amount: number; status: string | null }>(),
  reference: {} as Record<string, string>,
}));
export const gateway = gatewayState as {
  answer: Answer;
  sent: { key: string; speed: unknown; amount: number }[];
  refunds: Map<string, { amount: number; status: string | null }>;
  reference: Record<string, string>;
};
const desk = vi.hoisted(() => ({ adminId: "" }));

vi.mock("razorpay", () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      refunds: {
        fetch: async (id: string) => ({
          id,
          currency: "INR",
          acquirer_data: gatewayState.reference,
          ...gatewayState.refunds.get(id),
        }),
      },
      orders: {},
      payments: {},
    };
  }),
}));
vi.mock("../../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: desk.adminId, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({
    trigger: async () => ({ result: { status: "processed" } }),
    triggerBulk: vi.fn(),
  }),
}));
// react-email's renderer needs ESM dynamic import, which this tier's VM lacks; the row is what is pinned.
vi.mock("../../../lib/email/render", async () => {
  const { renderToStaticMarkup } =
    await vi.importActual<typeof import("react-dom/server")>(
      "react-dom/server",
    );
  return {
    renderEmail: async (element: import("react").ReactElement) => {
      const html = renderToStaticMarkup(element);
      return { html, text: html };
    },
  };
});
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
      "../../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("../../../lib/payments/discovery/refund-discovery", async () => ({
  discoverGatewayRefunds: async () =>
    (
      await vi.importActual<typeof import("../../fixtures/quiet-discovery")>(
        "../../fixtures/quiet-discovery",
      )
    ).quietRefundDiscovery(),
}));

import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { gatewayKeysForSuite } from "./harness-webhook";

const DAY_MS = 86_400_000;

const refundEndpoint = async (
  _url: string | URL | globalThis.Request,
  init?: RequestInit,
) => {
  const key = new Headers(init?.headers).get("X-Refund-Idempotency") ?? "";
  const body = JSON.parse(String(init?.body));
  gateway.sent.push({ key, speed: body.speed, amount: body.amount });
  if ("refuses" in gateway.answer) {
    return new Response(
      JSON.stringify({
        error: {
          code: "BAD_REQUEST_ERROR",
          description: gateway.answer.refuses,
        },
      }),
      { status: 400 },
    );
  }
  const id = `rfnd_dbtier_${randomUUID()}`;
  const refund = { amount: body.amount, status: gateway.answer.status };
  gateway.refunds.set(id, refund);
  if (gateway.answer.lost) throw new TypeError("fetch failed");
  return new Response(
    JSON.stringify({
      id,
      currency: "INR",
      notes: body.notes,
      ...(gateway.answer.reference
        ? { acquirer_data: gateway.answer.reference }
        : {}),
      ...refund,
    }),
    { status: 200 },
  );
};

/** Razorpay's words for a payment past six months, and for one whose method takes no instant refund. */
export const TOO_OLD =
  "Refund is not supported by the bank because the payment is more than 6 months old";
export const LOW_BALANCE =
  "Your account does not have enough balance to carry out the refund operation.";

/** Keys, a fresh gateway and a fresh admin for every case. */
export function handPaidRefundSuite(): void {
  gatewayKeysForSuite(refundEndpoint as typeof fetch);
  beforeEach(async () => {
    gateway.answer = { status: "processed" };
    gateway.sent.length = 0;
    gateway.refunds.clear();
    gateway.reference = {};
    // Only this case's refunds are in the job's bounded read.
    await prisma.refund.updateMany({
      where: { status: "PENDING" },
      data: { status: "CANCELLED" },
    });
    desk.adminId = (await seedUser("ADMIN")).userId;
  });
}

export const PRICE = 400_000;

/** A ₹4,000.00 class seat paid by card `days` ago, with its capture at the gateway. */
export async function paidDaysAgo(days: number) {
  const shape = { price: PRICE, sessions: 4, delivered: 1 };
  const cls = await seedClassUnderWay(await seedHost(), shape);
  const seat = await seatClassBuyer(cls, shape);
  const at = new Date(Date.now() - days * DAY_MS);
  const gatewayPaymentId = `pay_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  await prisma.payment.update({
    where: { id: seat.paymentId },
    data: { createdAt: at, capturedAt: at, gatewayPaymentId },
  });
  return { ...seat, gatewayPaymentId };
}

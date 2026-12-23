/**
 * A plan editor's move and a team change on the same plan, in two sessions.
 * The editor takes its calendar batch for the team it read, then queues behind
 * the accept on the plan row; once the accept commits it reads a member whose
 * calendar it never held and refuses, with no session moved. Real Postgres,
 * disposable CI database only.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost, untilLockWaiter } from "./harness";
import { seedWebinar } from "./harness-seats";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async function () {
    return {
      id: `order_${randomUUID()}`,
      client_secret: null,
    };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: vi.fn(async () => true),
}));
vi.mock("../../../lib/novu", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      // Vitest refuses a read of an export the mock does not have.
      has: (_target, prop) => prop !== "then",
      // Not a thenable, so the factory result stays the module.
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});
vi.mock("../../../lib/email", () => {
  const noop = vi.fn(async function () {
    return { success: true };
  });
  return new Proxy(
    {},
    {
      // Vitest refuses a read of an export the mock does not have.
      has: (_target, prop) => prop !== "then",
      // Not a thenable, so the factory result stays the module.
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});
vi.mock(
  "../../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../../fixtures/content-validation-stub.vt")
    >("../../fixtures/content-validation-stub.vt"),
);
const sessionUser = vi.hoisted(() => ({
  current: { id: "" } as Record<string, unknown>,
}));
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => ({ user: sessionUser.current }),
}));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
    "../../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));

import { PATCH as patchWebinar } from "../../../app/api/bookings/webinars/crud-with-plan/route";
import { lockPlanRow } from "../../../lib/collaborators/team";

describe("a plan editor's move", () => {
  it("queued behind a simultaneous accept on the plan is refused, and no session moves", async () => {
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: futureAt(6, 9),
    });
    const invitee = await seedHost();
    const pending = await prisma.collaborator.create({
      data: {
        expertProfileId: invitee.expertProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: webinar.planId,
        role: "GUEST_SPEAKER",
        tier: "CREW",
        revenueShareBps: 1000,
      },
    });
    sessionUser.current = { id: webinar.host.userId };
    const move = () =>
      patchWebinar(
        new NextRequest("https://x.test/api/bookings/webinars/crud-with-plan", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: webinar.planId,
            webinarId: webinar.webinarId,
            scheduledAt: futureAt(9, 14).toISOString(),
          }),
        }),
      );

    // The accept holds the plan row as every team change does. The editor
    // starts meanwhile: it reads a team without the invitee, takes its batch
    // and waits on the plan row until the accept commits.
    let moved: Promise<Response> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await lockPlanRow(tx, { planType: "webinar", planId: webinar.planId });
        await tx.collaborator.update({
          where: { id: pending.id },
          data: { status: "ACCEPTED" },
        });
        moved = move();
        await untilLockWaiter();
      },
      { timeout: 20_000 },
    );
    if (!moved) throw new Error("The editor never started");
    const response = await moved;

    expect(response.status).toBe(409);
    const sessions = await prisma.appointmentOccurrence.findMany({
      where: { appointmentId: webinar.appointmentId },
    });
    expect(sessions.map((s) => s.startsAt)).toEqual([webinar.startsAt]);
  });
});

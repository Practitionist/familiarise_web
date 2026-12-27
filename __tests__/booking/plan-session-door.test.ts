/**
 * @vitest-environment node
 */

/**
 * The shared door of the return and drop routes answers 400 for an occurrence
 * id that is not a uuid, before any read, instead of letting the native uuid
 * column raise a 500.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u-1", expertProfileId: "cp-1" } },
  }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  eventMutationLimiter: {},
}));
vi.mock("@/lib/api/idempotency", () => ({
  withIdempotency: (
    req: Request,
    _opts: unknown,
    handler: (body: unknown) => Promise<Response>,
  ) => req.json().then(handler),
}));
const dropSessionToPlan = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
const returnSessionToPlan = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
vi.mock("@/lib/booking/session-drop", async () => ({
  ...(await vi.importActual<typeof import("@/lib/booking/session-drop")>(
    "@/lib/booking/session-drop",
  )),
  dropSessionToPlan: (...a: unknown[]) => dropSessionToPlan(...(a as [])),
}));
vi.mock("@/lib/booking/session-return", async () => ({
  ...(await vi.importActual<typeof import("@/lib/booking/session-return")>(
    "@/lib/booking/session-return",
  )),
  returnSessionToPlan: (...a: unknown[]) => returnSessionToPlan(...(a as [])),
}));

import { NextRequest } from "next/server";
import { POST as dropRoute } from "@/app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/drop/route";
import { POST as returnRoute } from "@/app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/return/route";

const APPT = "01934a1c-5b6f-7c2d-8e9f-0a1b2c3d4e5f";
const OCC = "01934a1c-5b6f-7c2d-8e9f-0a1b2c3d4e60";

const post = (route: typeof dropRoute, occurrenceId: string, body: object) =>
  route(
    new NextRequest(`http://localhost/api/appointments/${APPT}/x`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    }),
    { params: Promise.resolve({ appointmentId: APPT, occurrenceId }) },
  );

beforeEach(() => {
  dropSessionToPlan.mockClear();
  returnSessionToPlan.mockClear();
});

it.each([
  ["drop", dropRoute, { acceptsStrike: false }, dropSessionToPlan],
  ["return", returnRoute, {}, returnSessionToPlan],
] as const)(
  "the %s route answers 400 for a malformed occurrence id and 200 for a uuid",
  async (_door, route, body, act) => {
    const bad = await post(route, "not-a-uuid", body);
    expect(bad.status).toBe(400);
    expect(act).not.toHaveBeenCalled();

    expect((await post(route, OCC, body)).status).toBe(200);
    expect(act).toHaveBeenCalledTimes(1);
  },
);

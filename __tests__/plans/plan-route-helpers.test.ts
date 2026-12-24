/**
 * @vitest-environment node
 */

/**
 * The consultation and mentorship plan routes end their catch in one failure
 * body and open their edits through one ownership body: the same 404, 403, 401
 * and 500 sentences, and the Sentry subsystem each family has always used.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockCapture = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => mockCapture(...a),
}));

import { Prisma } from "@prisma/client";
import {
  openPlanEdit,
  planOwnedByUser,
  requireSignedIn,
} from "@/lib/api/plans/owned-plan";
import { planRouteFailure } from "@/lib/api/plans/plan-route-failure";

const answer = async (response: Response) => ({
  status: response.status,
  json: await response.json(),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("planRouteFailure", () => {
  const gone = new Prisma.PrismaClientKnownRequestError("gone", {
    code: "P2025",
    clientVersion: "test",
  });

  it("answers 404 for a vanished row, naming the plan, and reports nothing", async () => {
    expect(
      await answer(planRouteFailure(gone, "subscription plan", "updating")),
    ).toEqual({
      status: 404,
      json: { error: "Subscription plan not found" },
    });
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it.each([
    ["consultation plan", "bookings", "fetching", "fetching"],
    ["subscription plan", "plans", "deleting", "deleting"],
    ["consultation plan", "bookings", "archiving", "updating"],
  ] as const)(
    "reports a %s failure once under %s and answers 500 for %s",
    async (plan, subsystem, verb, answerVerb) => {
      const boom = new Error("boom");

      const out = await answer(planRouteFailure(boom, plan, verb));

      expect(out).toEqual({
        status: 500,
        json: { error: `An error occurred while ${answerVerb} the ${plan}` },
      });
      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mockCapture).toHaveBeenCalledWith(boom, { tags: { subsystem } });
    },
  );
});

describe("requireSignedIn", () => {
  it("answers 401 for no session and hands the session back otherwise", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const refused = await requireSignedIn();
    if (refused.ok) throw new Error("expected a refusal");
    expect(await answer(refused.response)).toEqual({
      status: 401,
      json: { error: "Authentication required" },
    });

    mockGetSession.mockResolvedValueOnce({ user: { id: "u1" } });
    expect(await requireSignedIn()).toMatchObject({ ok: true });
  });
});

describe("planOwnedByUser", () => {
  const input = {
    noun: "consultation plan",
    verb: "delete",
    userId: "u1",
    ownerUserId: (plan: { owner: string }) => plan.owner,
  } as const;

  it("answers 404 for a missing plan and 403 for another user's, with the verb in the sentence", async () => {
    const missing = planOwnedByUser(null, input);
    const foreign = planOwnedByUser({ owner: "u2" }, input);

    if (missing.ok || foreign.ok) throw new Error("expected refusals");
    expect(await answer(missing.response)).toEqual({
      status: 404,
      json: { error: "Consultation plan not found" },
    });
    expect(await answer(foreign.response)).toEqual({
      status: 403,
      json: {
        error: "You do not have permission to delete this consultation plan",
      },
    });
  });

  it("hands back the plan of its owner", () => {
    expect(planOwnedByUser({ owner: "u1" }, input)).toEqual({
      ok: true,
      plan: { owner: "u1" },
    });
  });
});

describe("openPlanEdit", () => {
  const open = (load: Mock) =>
    openPlanEdit({
      noun: "subscription plan",
      verb: "update",
      planId: Promise.resolve("sp-1"),
      load,
      ownerUserId: (plan: { owner: string }) => plan.owner,
    });

  it("loads nothing for a caller who is not signed in", async () => {
    mockGetSession.mockResolvedValue(null);
    const load = vi.fn();

    const out = await open(load);

    if (out.ok) throw new Error("expected a refusal");
    expect(out.response.status).toBe(401);
    expect(load).not.toHaveBeenCalled();
  });

  it("loads the plan by the id from the params and hands back the owner's session and plan", async () => {
    mockGetSession.mockResolvedValue({ user: { id: "u1" } });
    const load = vi.fn().mockResolvedValue({ owner: "u1" });

    const out = await open(load);

    expect(load).toHaveBeenCalledWith("sp-1");
    expect(out).toMatchObject({
      ok: true,
      planId: "sp-1",
      plan: { owner: "u1" },
    });
  });
});

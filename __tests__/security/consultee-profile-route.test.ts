/**
 * @vitest-environment node
 */

/**
 * The learner profile is read in full by its owner and ADMIN and in the public
 * shape by STAFF, edited and deleted only by its owner (deleted only with
 * nothing live or paid behind it), and an edit that omits a list leaves the
 * stored list alone.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const caller = vi.hoisted(() => ({
  id: "u-buyer",
  role: "USER",
  learnerProfileId: "cee-1",
}));
vi.mock("../../lib/prisma", () => {
  const count = () => ({ count: vi.fn(async () => 0) });
  return {
    __esModule: true,
    default: {
      learnerProfile: {
        findUnique: vi.fn(),
        update: vi.fn(async function () {
          return { id: "cee-1" };
        }),
        delete: vi.fn(),
      },
      consultation: count(),
      mentorship: count(),
      trial: count(),
      rescheduleRequest: count(),
      appointmentParticipant: count(),
      payment: count(),
      orgMembership: count(),
    },
  };
});
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: caller } }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import * as route from "@/app/api/user/consultees/[id]/route";
import { publicProfileUserSelect } from "@/lib/data/consultant-public";

const { DELETE, GET, PATCH } = route;

const db = prisma as unknown as {
  learnerProfile: Record<"findUnique" | "update" | "delete", Mock>;
  consultation: { count: Mock };
};

const params = { params: Promise.resolve({ id: "cee-1" }) };
const call = (method: string, body?: unknown) =>
  new NextRequest("http://localhost/api/user/consultees/cee-1", {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(caller, {
    id: "u-buyer",
    role: "USER",
    learnerProfileId: "cee-1",
  });
  db.learnerProfile.findUnique.mockResolvedValue({
    id: "cee-1",
    userId: "u-buyer",
  });
  db.consultation.count.mockResolvedValue(0);
});

it("refuses STAFF: only the owner deletes a learner profile", async () => {
  Object.assign(caller, { id: "u-staff", role: "STAFF" });
  const res = await DELETE(call("DELETE"), params);
  expect(res.status).toBe(403);
  expect(db.learnerProfile.delete).not.toHaveBeenCalled();
});

it("refuses the owner while a booking is still live", async () => {
  db.consultation.count.mockResolvedValueOnce(1);
  const res = await DELETE(call("DELETE"), params);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({
    code: "ACTIVE_APPOINTMENTS_BLOCK_DELETE",
  });
  expect(db.learnerProfile.delete).not.toHaveBeenCalled();
});

it("refuses an owner who ever made a request, paid or not, without deleting", async () => {
  // The live-booking check filters by status; the history count does not.
  db.consultation.count.mockImplementation(async (args: unknown) =>
    "status" in (args as { where: object }).where ? 0 : 1,
  );
  const res = await DELETE(call("DELETE"), params);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "BOOKING_HISTORY_BLOCKS_DELETE",
  });
  expect(db.learnerProfile.delete).not.toHaveBeenCalled();
});

it("answers 409 when a request made after the count makes the key refuse the delete", async () => {
  db.learnerProfile.delete.mockRejectedValueOnce(
    Object.assign(new Error("Foreign key constraint violated"), {
      code: "P2003",
    }),
  );
  const res = await DELETE(call("DELETE"), params);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "BOOKING_HISTORY_BLOCKS_DELETE",
  });
});

it("deletes an owner with no payments and no requests", async () => {
  const res = await DELETE(call("DELETE"), params);
  expect(res.status).toBe(200);
  expect(db.learnerProfile.delete).toHaveBeenCalledTimes(1);
});

it("an edit that omits skillsToDevelop leaves the stored list untouched", async () => {
  await PATCH(call("PATCH", { aboutMe: "Hello" }), params);
  const { data } = (
    db.learnerProfile.update.mock.calls as unknown as Array<
      [{ data: Record<string, unknown> }]
    >
  )[0][0];
  expect(data.skillsToDevelop).toBeUndefined();
  expect(data.aboutMe).toBe("Hello");
});

describe("who reads and edits a learner profile", () => {
  const asOperator = (role: "ADMIN" | "STAFF") =>
    Object.assign(caller, { id: "u-ops", role, learnerProfileId: null });
  const readArgs = () =>
    db.learnerProfile.findUnique.mock.calls[0]?.[0] as Record<string, unknown>;

  it.each([
    ["the owner", () => undefined],
    ["ADMIN", () => asOperator("ADMIN")],
  ])("%s reads the whole profile", async (_who, as) => {
    as();
    const res = await GET(call("GET"), params);
    expect(res.status).toBe(200);
    expect(readArgs()).toHaveProperty("include");
  });

  it("STAFF read only the public profile fields", async () => {
    asOperator("STAFF");
    const res = await GET(call("GET"), params);
    expect(res.status).toBe(200);
    expect(readArgs()).toEqual({
      where: { id: "cee-1" },
      select: {
        id: true,
        userId: true,
        user: { select: publicProfileUserSelect },
      },
    });
  });

  it("another learner is refused", async () => {
    Object.assign(caller, { id: "u-other", learnerProfileId: "cee-2" });
    expect((await GET(call("GET"), params)).status).toBe(403);
  });

  it.each(["ADMIN", "STAFF"] as const)(
    "%s cannot edit a learner's profile",
    async (role) => {
      asOperator(role);
      const res = await PATCH(call("PATCH", { aboutMe: "x" }), params);
      expect(res.status).toBe(403);
      expect(db.learnerProfile.update).not.toHaveBeenCalled();
    },
  );

  it("offers no create", () => {
    expect(route).not.toHaveProperty("POST");
  });
});

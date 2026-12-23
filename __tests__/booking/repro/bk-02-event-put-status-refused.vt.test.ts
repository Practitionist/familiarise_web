/**
 * @vitest-environment node
 */

// Invariant: an event PUT never writes status CANCELLED; cancellation goes through the cancel route (409 USE_CANCEL_ROUTE).

import { beforeEach, describe, expect, it, vi } from "vitest";
const webinarFindUnique = vi.hoisted(() => vi.fn());
const webinarUpdate = vi.hoisted(() => vi.fn());
const classFindUnique = vi.hoisted(() => vi.fn());
const classUpdate = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/prisma", () => ({
  __esModule: true,
  default: {
    webinar: {
      findUnique: (...a: unknown[]) => webinarFindUnique(...a),
      update: (...a: unknown[]) => webinarUpdate(...a),
    },
    class: {
      findUnique: (...a: unknown[]) => classFindUnique(...a),
      update: (...a: unknown[]) => classUpdate(...a),
    },
  },
}));
vi.mock("../../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: async () => ({
    session: {
      user: { id: "u-owner", role: "CONSULTANT", expertProfileId: "cp-1" },
    },
  }),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
  authorizeEventAccess: async () => null,
}));

import { NextRequest } from "next/server";
import { PUT as webinarPut } from "../../../app/api/bookings/webinars/[webinarId]/route";
import { PUT as classPut } from "../../../app/api/bookings/classes/[classId]/route";

const put = (body: unknown) =>
  new NextRequest("http://localhost/x", {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  vi.clearAllMocks();
  webinarFindUnique.mockResolvedValue({ status: "SCHEDULED" });
  classFindUnique.mockResolvedValue({ status: "SCHEDULED" });
  webinarUpdate.mockResolvedValue({ id: "w1", status: "CANCELLED" });
  classUpdate.mockResolvedValue({ id: "c1", status: "CANCELLED" });
});

describe("event PUT refuses a status write", () => {
  it("webinar: PUT {status:CANCELLED} -> 409 USE_CANCEL_ROUTE, no status write", async () => {
    const res = await webinarPut(put({ status: "CANCELLED" }), {
      params: Promise.resolve({ webinarId: "w1" }),
    });
    expect(webinarUpdate).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "USE_CANCEL_ROUTE" });
  });

  it("class: PUT {status:CANCELLED} -> 409 USE_CANCEL_ROUTE, no status write", async () => {
    const res = await classPut(put({ status: "CANCELLED" }), {
      params: Promise.resolve({ classId: "c1" }),
    });
    expect(classUpdate).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "USE_CANCEL_ROUTE" });
  });

  it("class: an inverted scheduling period is a 400, never written", async () => {
    const res = await classPut(
      put({
        schedulingPeriodStartsAt: "2026-11-02T00:00:00.000Z",
        schedulingPeriodEndsAt: "2026-11-01T00:00:00.000Z",
      }),
      { params: Promise.resolve({ classId: "c1" }) },
    );
    expect(res.status).toBe(400);
    expect(classUpdate).not.toHaveBeenCalled();
  });
});

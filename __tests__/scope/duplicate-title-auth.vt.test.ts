/**
 * @vitest-environment node
 */

/**
 * The plan editors' duplicate-title probe is signed-in only and answers only
 * about the caller's own plans; staff may ask about anyone's.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const auth: {
  session: {
    user: { id: string; role: string; expertProfileId: string | null };
  } | null;
} = vi.hoisted(() => ({ session: null }));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async () =>
    auth.session
      ? { session: auth.session }
      : {
          error: new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
          }),
        },
  ),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
}));
const findFirst = vi.hoisted(() =>
  vi.fn(async function () {
    return { id: "plan-1" };
  }),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    consultationPlan: {
      findFirst: (...a: unknown[]) => findFirst(...(a as [])),
    },
    mentorshipPlan: {
      findFirst: (...a: unknown[]) => findFirst(...(a as [])),
    },
    webinarPlan: { findFirst: (...a: unknown[]) => findFirst(...(a as [])) },
    classPlan: { findFirst: (...a: unknown[]) => findFirst(...(a as [])) },
  },
}));

import { NextRequest } from "next/server";
import { GET as consultations } from "@/app/api/bookings/consultations/check-duplicate-title/route";
import { GET as subscriptions } from "@/app/api/bookings/subscriptions/check-duplicate-title/route";
import { GET as webinars } from "@/app/api/bookings/webinars/check-duplicate-title/route";
import { GET as classes } from "@/app/api/bookings/classes/check-duplicate-title/route";

const req = (consultantProfileId: string) =>
  new NextRequest(
    `http://localhost/x?title=Intro&expertProfileId=${consultantProfileId}`,
  );

const ROUTES = { consultations, subscriptions, webinars, classes };

beforeEach(() => {
  vi.clearAllMocks();
  auth.session = {
    user: { id: "u-1", role: "CONSULTANT", expertProfileId: "cp-own" },
  };
});

describe.each(Object.entries(ROUTES))("%s check-duplicate-title", (_n, GET) => {
  it("answers an unrecognised failure with plain copy, never its raw message", async () => {
    findFirst.mockRejectedValueOnce(
      new Error('relation "ClassPlan" column "title" does not exist'),
    );
    const res = await GET(req("cp-own"));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("We couldn't check that title. Try again.");
    expect(JSON.stringify(body)).not.toContain("ClassPlan");
  });

  it("401s without a session and reads nothing", async () => {
    auth.session = null;
    expect((await GET(req("cp-own"))).status).toBe(401);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("403s when probing another consultant's plans", async () => {
    const res = await GET(req("cp-someone-else"));
    expect(res.status).toBe(403);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("answers for the caller's own plans, case-insensitively", async () => {
    const res = await GET(req("cp-own"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isDuplicate: true });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          expertProfileId: "cp-own",
          title: { equals: "Intro", mode: "insensitive" },
        }),
      }),
    );
  });

  it("lets staff check any consultant", async () => {
    auth.session = {
      user: { id: "u-staff", role: "STAFF", expertProfileId: null },
    };
    expect((await GET(req("cp-someone-else"))).status).toBe(200);
  });
});

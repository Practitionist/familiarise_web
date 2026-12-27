/**
 * Changing a colleague between staff and admin, on real Postgres with the real role gate: an admin only, after a fresh
 * sign-in, never on themselves; the colleague is signed out everywhere; and two admins acting on each other at the same
 * moment never leave the team without one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Prisma, type PlatformRole } from "@prisma/client";

import prisma from "../../../lib/prisma";
import { raceBehindLock, seedUser, settledValues } from "../seed";
import { post, signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../../lib/maintenance-cron", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/maintenance-cron")>(
    "../../../lib/maintenance-cron",
  )),
  readMaintenancePhase: async () => "OFF",
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { PATCH } from "../../../app/api/admin/team/members/[userId]/route";
import { GET as controlsGet } from "../../../app/api/admin/payout-controls/route";
import { POST as issueCredit } from "../../../app/api/admin/referrals/credits/route";

const act = async (userId: string, body: object) => {
  const res = await PATCH(post(body) as NextRequest, {
    params: Promise.resolve({ userId }),
  });
  const { code } = (await res.json()) as { code?: string };
  return { status: res.status, code };
};
const changeRole = (userId: string, role: string) =>
  act(userId, { action: "change-role", role });
const suspend = (userId: string) =>
  act(userId, { action: "suspend", suspensionDays: 7, confirm: "CANCEL" });
const DONE = { status: 200, code: undefined };

const personOf = (id: string) =>
  prisma.user.findUniqueOrThrow({
    where: { id },
    select: {
      role: true,
      banned: true,
      staffProfile: { select: { id: true } },
      adminProfile: { select: { id: true } },
      _count: { select: { sessions: true } },
    },
  });

/** A colleague signed in on two devices. */
async function colleague(role: "STAFF" | "ADMIN") {
  const { userId } = await seedUser(role);
  await prisma.session.createMany({
    data: ["phone", "laptop"].map((device) => ({
      id: randomUUID(),
      token: `${device}-${randomUUID()}`,
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
    })),
  });
  return userId;
}
const as = (id: string, role: PlatformRole = "ADMIN") => {
  signedIn.current = { id, role };
};

let admin: string;
beforeEach(async () => {
  admin = await signInAs("ADMIN");
});

describe("changing a colleague's role", () => {
  it("makes staff an admin, signs them out everywhere and says who did it and why", async () => {
    const id = await colleague("STAFF");

    expect(await changeRole(id, "ADMIN")).toEqual(DONE);

    expect(await personOf(id)).toMatchObject({
      role: "ADMIN",
      adminProfile: { id: expect.any(String) },
      _count: { sessions: 0 },
    });
    expect(
      await prisma.opsActionLog.findMany({
        where: { targetId: id },
        select: { action: true, actorUserId: true, reason: true, before: true },
      }),
    ).toEqual([
      {
        action: "team.member.change-role",
        actorUserId: admin,
        reason: "database tier decision",
        before: { role: "STAFF" },
      },
    ]);
  });

  it("makes an admin staff: they are signed out, and the server refuses what only an admin may do", async () => {
    const id = await colleague("ADMIN");

    expect(await changeRole(id, "STAFF")).toEqual(DONE);

    const now = await personOf(id);
    expect(now).toMatchObject({
      role: "STAFF",
      staffProfile: { id: expect.any(String) },
      _count: { sessions: 0 },
    });
    // The session carries the stored role, read on every request.
    as(id, now.role!);
    expect((await controlsGet()).status).toBe(200);
    const gift = await issueCredit(post({ userId: id, amountPaise: 100 }), {
      params: Promise.resolve({}),
    });
    expect(gift.status).toBe(403);
  });

  it("is refused for oneself, for the role they already hold, for a customer and for anything but staff or admin", async () => {
    const staff = await colleague("STAFF");
    const customer = (await seedUser()).userId;

    expect(await changeRole(admin, "STAFF")).toEqual({
      status: 409,
      code: "SELF_ROLE_CHANGE_FORBIDDEN",
    });
    expect(await changeRole(staff, "STAFF")).toEqual({
      status: 409,
      code: "ROLE_UNCHANGED",
    });
    expect(await changeRole(customer, "ADMIN")).toEqual({
      status: 400,
      code: "NOT_AN_OPERATOR",
    });
    expect((await changeRole(staff, "USER")).status).toBe(400);
    expect((await act(staff, { action: "change-role" })).status).toBe(400);

    expect((await personOf(admin)).role).toBe("ADMIN");
    expect(await personOf(staff)).toMatchObject({
      role: "STAFF",
      _count: { sessions: 2 },
    });
    expect((await personOf(customer)).role).toBe("USER");
  });

  it("is an admin's alone, and asks for a fresh sign-in", async () => {
    const id = await colleague("STAFF");
    await signInAs("STAFF");
    expect(await changeRole(id, "ADMIN")).toMatchObject({ status: 403 });

    await signInAs("ADMIN");
    signedIn.current!.signedInAt = new Date(Date.now() - 16 * 60_000);
    expect(await changeRole(id, "ADMIN")).toEqual({
      status: 403,
      code: "REAUTH_REQUIRED",
    });
    expect((await personOf(id)).role).toBe("STAFF");
  });
});

describe("two admins acting on each other at the same moment", () => {
  it.each([
    ["changing the role", (id: string) => changeRole(id, "STAFF")],
    ["suspending", suspend],
  ])("%s: only the first goes through", async (_what, remove) => {
    const pair = [admin, (await seedUser("ADMIN")).userId];
    const lock = Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(pair)}) FOR UPDATE`;

    const { fulfilled } = settledValues(
      await raceBehindLock(
        lock,
        pair.map((actor, i) => () => {
          as(actor);
          return remove(pair[1 - i]);
        }),
      ),
    );

    expect(fulfilled.map((a) => a.status).sort()).toEqual([200, 403]);
    const left = (await Promise.all(pair.map(personOf))).filter(
      (p) => p.role === "ADMIN" && !p.banned,
    );
    expect(left).toHaveLength(1);
  });
});

/**
 * The only admin who can sign in can't delete their own account or be erased, on real Postgres through both doors: the
 * account and the request stay as they were, and both work once there is another admin. Two admins leaving at the same
 * moment never both go, and nobody else's deletion or erasure is held up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";

import "../harness-operator-doors";
import prisma from "../../../lib/prisma";
import { eraseRequest } from "../../fixtures/erasure-door";
import { signedIn } from "../harness-signed-in";
import {
  raceBehindLock,
  seedUser,
  settledValues,
  waitForLockWaiters,
} from "../seed";

vi.mock(
  "../../../lib/stream-client",
  async () =>
    await vi.importActual<
      typeof import("../../fixtures/erasure-stream-client-stub")
    >("../../fixtures/erasure-stream-client-stub"),
);
vi.mock(
  "../../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../../fixtures/profile-files-erasure-stub")
    >("../../fixtures/profile-files-erasure-stub"),
);
vi.mock("../../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));
vi.mock("../../../lib/novu/client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/novu/client")>(
    "../../../lib/novu/client",
  )),
  isNovuConfigured: () => true,
}));

import { POST as processRequest } from "../../../app/api/admin/erasure-requests/[id]/process/route";
import { DELETE as deleteAccount } from "../../../app/api/user/[id]/route";

const as = (id: string, role: "ADMIN" | "STAFF" | "USER" = "ADMIN") => {
  signedIn.current = { id, role };
};
const answerOf = async (response: Promise<Response>) => {
  const res = await response;
  const body = (await res.json()) as { code?: string; error?: string };
  return { ...body, status: res.status };
};
const leave = (id: string) =>
  answerOf(
    deleteAccount(
      new NextRequest(`http://localhost/api/user/${id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id }) },
    ),
  );
const askToBeErased = async (userId: string) =>
  (await prisma.erasureRequest.create({ data: { userId } })).id;
const erase = (id: string) =>
  answerOf(
    processRequest(eraseRequest(id), { params: Promise.resolve({ id }) }),
  );
const rowOf = (id: string) =>
  prisma.user.findUnique({
    where: { id },
    select: { name: true, email: true, role: true, erasedAt: true },
  });
const isErased = async (id: string) => {
  const row = await rowOf(id);
  return !row || row.erasedAt !== null;
};
const requestState = (id: string) =>
  prisma.erasureRequest.findUniqueOrThrow({
    where: { id },
    select: { status: true },
  });
const newAdmin = async () => (await seedUser("ADMIN")).userId;

/** The tier shares one database, so the admins of other suites are held back while one here is the only one. */
let heldBack: string[] = [];
let admin: string;
beforeEach(async () => {
  heldBack = (
    await prisma.user.findMany({
      where: { role: "ADMIN", banned: { not: true } },
      select: { id: true },
    })
  ).map((user) => user.id);
  await prisma.user.updateMany({
    where: { id: { in: heldBack } },
    data: { banned: true },
  });
  admin = await newAdmin();
  as(admin);
});
afterEach(async () => {
  await prisma.user.updateMany({
    where: { id: { in: heldBack } },
    data: { banned: false },
  });
});

describe("the only admin who can sign in", () => {
  it("can't delete their account, and can once someone else is an admin", async () => {
    const before = await rowOf(admin);

    expect(await leave(admin)).toMatchObject({
      status: 409,
      code: "LAST_ADMIN",
      error: expect.stringContaining("Make someone else an admin"),
    });
    expect(await rowOf(admin)).toEqual(before);
    expect(
      await prisma.erasureRequest.count({ where: { userId: admin } }),
    ).toBe(0);

    await newAdmin();
    expect((await leave(admin)).status).toBeLessThan(300);
    expect(await isErased(admin)).toBe(true);
  });

  it("can't be erased; their request stays open and is finished later", async () => {
    const before = await rowOf(admin);
    const request = await askToBeErased(admin);

    expect(await erase(request)).toMatchObject({
      status: 409,
      code: "LAST_ADMIN",
      error: expect.stringContaining("The request stays open"),
    });
    expect(await rowOf(admin)).toEqual(before);
    expect(await requestState(request)).toEqual({ status: "PENDING" });

    as(await newAdmin());
    expect((await erase(request)).status).toBeLessThan(300);
    expect(await isErased(admin)).toBe(true);
  });

  it.each([
    ["suspended", { banned: true }],
    ["erased already", { erasedAt: new Date() }],
  ])("is not helped by an admin who is %s", async (_who, data) => {
    await prisma.user.update({ where: { id: await newAdmin() }, data });
    expect((await leave(admin)).code).toBe("LAST_ADMIN");
  });
});

describe("two admins leaving at the same moment", () => {
  it.each([
    ["both deleting their account", false],
    ["one deleting, the other being erased", true],
  ])("%s: one goes and one stays", async (_what, erased) => {
    const pair = [admin, await newAdmin()];
    const request = erased ? await askToBeErased(pair[1]) : null;
    const { fulfilled, rejected } = settledValues(
      await raceBehindLock(
        Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(pair)}) FOR NO KEY UPDATE`,
        [
          () => leave(pair[0]),
          // The first has read its session once it is waiting.
          async () => {
            await waitForLockWaiters(1);
            as(pair[1]);
            return request ? erase(request) : leave(pair[1]);
          },
        ],
      ),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled.filter((a) => a.code === "LAST_ADMIN")).toHaveLength(1);
    const gone = await Promise.all(pair.map(isErased));
    expect(gone.filter(Boolean)).toHaveLength(1);
    if (request && !gone[1])
      expect(await requestState(request)).toEqual({ status: "PENDING" });
  });

  const newStaff = async () => (await seedUser("STAFF")).userId;
  /** A staff member who is made an admin, and `suspended` banned, while they delete their account. */
  async function promotedWhileLeaving(
    userId: string,
    suspended: string[] = [],
  ) {
    as(userId, "STAFF");
    const leaving = await prisma.$transaction(
      async (tx) => {
        await tx.user.updateMany({
          where: { id: { in: suspended } },
          data: { banned: true },
        });
        await tx.user.update({
          where: { id: userId },
          data: { role: "ADMIN" },
        });
        const answer = leave(userId);
        await waitForLockWaiters(1);
        return { answer };
      },
      { timeout: 20_000 },
    );
    return leaving;
  }

  it("holds back someone who becomes the only admin while they are deleting", async () => {
    const userId = await newStaff();
    const { answer } = await promotedWhileLeaving(userId, [admin]);
    expect(await answer).toMatchObject({ status: 409, code: "LAST_ADMIN" });
    expect(await isErased(userId)).toBe(false);
  });

  it("never waits for the admins' rows while it holds the one of someone just promoted", async () => {
    // The ids are random, so sort them: an admin action takes the admins' rows in that order.
    const [first, promoted] = [await newStaff(), await newStaff()].sort();
    await prisma.user.update({ where: { id: first }, data: { role: "ADMIN" } });
    const { answer } = await prisma.$transaction(
      async (ordered) => {
        const lock = (id: string) =>
          ordered.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR NO KEY UPDATE`;
        await lock(first);
        const leaving = await promotedWhileLeaving(promoted);
        await waitForLockWaiters(1);
        await lock(promoted);
        return leaving;
      },
      { timeout: 20_000 },
    );
    expect((await answer).status).toBeLessThan(300);
    expect(await isErased(promoted)).toBe(true);
  });
});

describe("everyone else, with one admin on the team", () => {
  it("staff and a learner still delete their account, and are still erased", async () => {
    for (const role of ["STAFF", "USER"] as const) {
      const [leaver, asker] = [await seedUser(role), await seedUser(role)];
      as(leaver.userId, role);
      expect((await leave(leaver.userId)).status).toBeLessThan(300);
      expect(await isErased(leaver.userId)).toBe(true);

      as(admin);
      const request = await askToBeErased(asker.userId);
      expect((await erase(request)).status).toBeLessThan(300);
      expect(await isErased(asker.userId)).toBe(true);
    }
  });
});

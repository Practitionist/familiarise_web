/**
 * A person takes back their own erasure request while nobody has started on it.
 * Withdrawing, the staff doors and the self-service deletion each move the
 * request with one conditional write, so of two that race exactly one wins.
 * Real Postgres, disposable CI database only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/erasure-vendors-succeed";
import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { eraseRequest } from "../fixtures/erasure-door";
import { seedLearner } from "./booking/harness";
import { holdOpen } from "./erasure-harness";
import { waitForLockWaiters } from "./seed";

vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
const mockActor = vi.hoisted(() => ({ id: "" }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { ...mockActor } } }),
  requireBackofficeSurface: async () => ({
    session: {
      user: { ...mockActor, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));

import { GET as listRequests } from "../../app/api/admin/erasure-requests/route";
import { POST as process } from "../../app/api/admin/erasure-requests/[id]/process/route";
import { POST as reject } from "../../app/api/admin/erasure-requests/[id]/reject/route";
import { DELETE as deleteAccount } from "../../app/api/user/[id]/route";
import { POST as fileRequest } from "../../app/api/users/me/erasure-requests/route";
import { POST as withdraw } from "../../app/api/users/me/erasure-requests/withdraw/route";
import { assertAccountTakesBookingsInTx } from "../../lib/booking/account-closing";

const STARTED =
  "We have already started deleting this account, so it can't be kept from here. Contact support now if you still want it.";
const NOTHING_WAITING =
  "No deletion request is waiting on this account, so there is nothing to take back.";

let userId: string;
beforeEach(async () => {
  userId = (await seedLearner()).userId;
  mockActor.id = userId;
});

const ask = (status: "PENDING" | "IN_PROGRESS" = "PENDING") =>
  prisma.erasureRequest.create({
    data: { userId, status, reason: "I pressed it by mistake" },
    select: { id: true },
  });
const read = (id: string) =>
  prisma.erasureRequest
    .findUniqueOrThrow({
      where: { id },
      select: { status: true, completedAt: true, reason: true },
    })
    .then(({ status, completedAt, reason }) => ({
      status,
      completedAt,
      reason,
    }));
const noticesOf = async (id: string) =>
  (
    await prisma.emailOutbox.findMany({
      where: { entityRef: `erasure:${id}` },
      select: { emailType: true, recipient: true, deliveryUserId: true },
    })
  ).map((row) => ({ ...row }));
const answer = async (response: Response) => {
  const { error, code } = (await response.json()) as {
    error?: string;
    code?: string;
  };
  return { status: response.status, error, code };
};
const takesBookings = () =>
  prisma
    .$transaction((tx) => assertAccountTakesBookingsInTx(tx, userId))
    .then(
      () => true,
      () => false,
    );
const listed = async (query: string) => {
  const response = await listRequests(
    new NextRequest(
      `http://localhost/api/admin/erasure-requests?limit=100&${query}`,
    ),
  );
  const { data } = (await response.json()) as {
    data: { status: string; user: { id: string } | null }[];
  };
  return data.filter((row) => row.user?.id === userId).map((r) => r.status);
};

const asAdmin = (id: string) => ({ params: Promise.resolve({ id }) });
const erase = (id: string) => process(eraseRequest(id), asAdmin(id));
const refuse = (id: string) =>
  reject(
    new NextRequest(
      `http://localhost/api/admin/erasure-requests/${id}/reject`,
      { method: "POST", body: JSON.stringify({ reason: "Lawful ground" }) },
    ),
    asAdmin(id),
  );
const deleteOwn = () =>
  deleteAccount(new NextRequest(`http://localhost/api/user/${userId}`), {
    params: Promise.resolve({ id: userId }),
  });

describe("keeping the account", () => {
  it("withdraws the pending request, keeps it as evidence, mails a receipt and opens booking again", async () => {
    const { id } = await ask();
    expect(await takesBookings()).toBe(false);

    const response = await withdraw();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      request: { id, status: "WITHDRAWN" },
    });

    expect(await read(id)).toEqual({
      status: "WITHDRAWN",
      completedAt: expect.any(Date),
      reason: "I pressed it by mistake",
    });
    const { email } = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true },
    });
    expect(await noticesOf(id)).toEqual([
      {
        emailType: "ERASURE_REQUEST_WITHDRAWN",
        recipient: email,
        deliveryUserId: userId,
      },
    ]);
    expect(await takesBookings()).toBe(true);
    expect(await listed("open=1")).toEqual([]);
    expect(await listed("status=WITHDRAWN")).toEqual(["WITHDRAWN"]);
  });

  it("lets the person ask again later, on a new request", async () => {
    const { id } = await ask();
    await withdraw();
    const again = await fileRequest(
      new Request("http://localhost/api/users/me/erasure-requests", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(again.status).toBe(201);
    expect((await read(id)).status).toBe("WITHDRAWN");
    expect(await listed("open=1")).toEqual(["PENDING"]);
  });

  it("makes the clean-up's request the person's own when they ask for deletion", async () => {
    const { id } = await prisma.erasureRequest.create({
      data: {
        userId,
        openedByCleanUp: true,
        processAfter: new Date(Date.now() + 86_400_000),
      },
    });
    const asked = await fileRequest(
      new Request("http://localhost/api/users/me/erasure-requests", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(asked.status).toBe(201);
    expect((await read(id)).status).toBe("WITHDRAWN");
    const open = await prisma.erasureRequest.findMany({
      where: { userId, status: "PENDING" },
    });
    expect(open).toMatchObject([
      { openedByCleanUp: false, processAfter: null },
    ]);
  });

  it("points to support once staff have started, and changes nothing", async () => {
    const { id } = await ask("IN_PROGRESS");
    expect(await answer(await withdraw())).toEqual({
      status: 409,
      error: STARTED,
      code: "ERASURE_IN_PROGRESS",
    });
    expect((await read(id)).status).toBe("IN_PROGRESS");
    expect(await noticesOf(id)).toEqual([]);
  });

  it("says so when nothing is waiting, and leaves another person's request alone", async () => {
    const other = await seedLearner();
    const theirs = await prisma.erasureRequest.create({
      data: { userId: other.userId },
      select: { id: true },
    });
    expect(await answer(await withdraw())).toEqual({
      status: 409,
      error: NOTHING_WAITING,
      code: "ERASURE_REQUEST_CLOSED",
    });
    expect((await read(theirs.id)).status).toBe("PENDING");
  });

  it("closes the request to staff: neither door acts on it", async () => {
    const { id } = await ask();
    await withdraw();
    for (const door of [erase, refuse]) {
      expect(await answer(await door(id))).toMatchObject({
        status: 409,
        code: "ERASURE_REQUEST_CLOSED",
      });
    }
    expect((await read(id)).status).toBe("WITHDRAWN");
  });
});

type Order = "the withdrawal first" | "the other first";
const ORDERS: Order[] = ["the withdrawal first", "the other first"];

describe.each(ORDERS)("two at the same request, %s", (order) => {
  const keptFirst = order === "the withdrawal first";

  /** Both have done their reads and queue behind the request's row, in this order, on their own connections. */
  async function race(id: string, rival: () => Promise<Response>) {
    const row = await holdOpen(
      (tx) =>
        tx.$queryRaw`SELECT 1 FROM "ErasureRequest" WHERE "id" = ${id} FOR UPDATE`,
    );
    const inOrder = keptFirst ? [withdraw, rival] : [rival, withdraw];
    const pressed: Promise<Response>[] = [];
    try {
      for (const press of inOrder) {
        pressed.push(press());
        await waitForLockWaiters(pressed.length);
      }
    } finally {
      await row.release();
    }
    const [first, second] = await Promise.all(pressed);
    return {
      kept: await answer(keptFirst ? first : second),
      rival: await answer(keptFirst ? second : first),
    };
  }
  const isErased = async () =>
    (
      await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { erasedAt: true },
      })
    ).erasedAt !== null;

  it("staff erasing: the account is kept whole or erased, never both", async () => {
    const { id } = await ask();
    const { kept, rival } = await race(id, () => erase(id));
    if (keptFirst) {
      expect(kept.status).toBe(200);
      expect(rival).toMatchObject({
        status: 409,
        code: "ERASURE_REQUEST_CLOSED",
      });
      expect((await read(id)).status).toBe("WITHDRAWN");
    } else {
      expect(kept).toEqual({
        status: 409,
        error: STARTED,
        code: "ERASURE_IN_PROGRESS",
      });
      expect(rival.status).toBeLessThan(300);
      expect(["IN_PROGRESS", "COMPLETED"]).toContain((await read(id)).status);
    }
    expect(await isErased()).toBe(!keptFirst);
  });

  it("staff refusing: one outcome stands", async () => {
    const { id } = await ask();
    const { kept, rival } = await race(id, () => refuse(id));
    expect([kept.status, rival.status]).toEqual(
      keptFirst ? [200, 409] : [409, 200],
    );
    expect((await read(id)).status).toBe(keptFirst ? "WITHDRAWN" : "REJECTED");
  });

  it("the person pressing twice: one withdraws, and one receipt is sent", async () => {
    const { id } = await ask();
    const { kept, rival } = await race(id, withdraw);
    expect([kept.status, rival.status].sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    expect(await noticesOf(id)).toHaveLength(1);
  });

  it("the person deleting the account: it is erased on a request that was never withdrawn", async () => {
    const { id } = await ask();
    const { email } = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true },
    });
    const { kept, rival } = await race(id, deleteOwn);
    expect(rival.status).toBe(202);
    expect(kept.status).toBe(keptFirst ? 200 : 409);
    expect(await isErased()).toBe(true);
    expect((await read(id)).status).toBe(
      keptFirst ? "WITHDRAWN" : "IN_PROGRESS",
    );
    expect(
      await prisma.erasureRequest.count({
        where: { userId, status: "IN_PROGRESS" },
      }),
    ).toBe(1);
    // The withdrawal's receipt does not outlive the erasure with the address on it.
    expect(
      (await noticesOf(id)).filter(
        (row) =>
          row.emailType === "ERASURE_REQUEST_WITHDRAWN" &&
          row.recipient === email,
      ),
    ).toEqual([]);
  });
});

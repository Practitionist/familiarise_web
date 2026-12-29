/**
 * An expert profile deleted while the same expert switches their default payout account, on two
 * connections: the deletion takes the expert row first, as every writer of a payout account does,
 * so it waits for the switch instead of deadlocking with it.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Client } from "pg";

import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";
import { assertDisposableDatabase } from "./guard";

const mockSession = vi.hoisted(() => ({ user: { id: "" } }));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => mockSession,
}));

import { DELETE } from "../../app/api/user/experts/[id]/route";

/** Resolves once another connection waits for a lock `client` holds. */
async function someoneWaitsFor(client: Client) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows } = await client.query<{ waiting: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
      ) AS waiting`);
    if (rows[0]?.waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("nothing waits for the switch");
}

it("the deletion waits for a default switch in progress, and neither deadlocks", async () => {
  await assertDisposableDatabase();
  const { userId, expertProfileId } = await seedHost();
  mockSession.user.id = userId;
  await prisma.payoutAccount.create({
    data: { expertProfileId, provider: "RAZORPAY", isDefault: true },
  });

  const switching = new Client({ connectionString: process.env.DATABASE_URL });
  await switching.connect();
  let deletion: Promise<Response> | undefined;
  try {
    await switching.query("BEGIN");
    await switching.query(
      'SELECT 1 FROM "ExpertProfile" WHERE id = $1 FOR UPDATE',
      [expertProfileId],
    );
    deletion = DELETE(
      new NextRequest(`http://localhost/api/user/experts/${expertProfileId}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: expertProfileId }) },
    );
    await someoneWaitsFor(switching);

    await switching.query(
      'UPDATE "PayoutAccount" SET "isDefault" = false WHERE "expertProfileId" = $1',
      [expertProfileId],
    );
    await switching.query("COMMIT");

    expect((await deletion).status).toBe(200);
  } finally {
    await switching.query("ROLLBACK").catch(() => undefined);
    await deletion?.catch(() => undefined);
    await switching.end();
  }
  expect(
    await prisma.expertProfile.count({ where: { id: expertProfileId } }),
  ).toBe(0);
  expect(await prisma.payoutAccount.count({ where: { expertProfileId } })).toBe(
    0,
  );
});

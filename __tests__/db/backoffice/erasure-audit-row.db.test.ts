/**
 * Erasing a person, refusing to, and reporting a breach each leave exactly one audit row naming the
 * admin and why, on real Postgres. An erasure without a reason, the typed word or a fresh sign-in
 * changes nothing, the row holds ids only, and the retry sweep finishes one with no person behind it.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import prisma from "../../../lib/prisma";
import { retryModerationEnforcement } from "../../../scripts/cleanup/retry-moderation-enforcement";
import { STEP_UP_WINDOW_MS } from "../../../lib/auth/step-up";
import { ERASE_BODY, eraseRequest } from "../../fixtures/erasure-door";
import { signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";
import { seedUser } from "../seed";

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
// The sweep's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

import { POST as reportBreach } from "../../../app/api/admin/data-breaches/route";
import { POST as process } from "../../../app/api/admin/erasure-requests/[id]/process/route";
import { POST as reject } from "../../../app/api/admin/erasure-requests/[id]/reject/route";

const PHONE = "+919812345678";

async function seedAsking() {
  const { userId } = await seedUser("USER", "asking person");
  const person = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { id: true, name: true, email: true },
  });
  const { id } = await prisma.erasureRequest.create({ data: { userId } });
  return { person, id };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const rowsOf = (targetId: string) =>
  prisma.opsActionLog.findMany({ where: { targetId } });
const statusOf = async (id: string) =>
  (await prisma.erasureRequest.findUniqueOrThrow({ where: { id } })).status;

let adminId: string;
beforeEach(async () => {
  adminId = await signInAs("ADMIN");
});

describe("erasing a person", () => {
  it.each([
    ["no reason", { confirm: "ERASE" }, 400, false],
    ["no typed word", { reason: ERASE_BODY.reason }, 400, false],
    ["another word", { ...ERASE_BODY, confirm: "erase" }, 400, false],
    ["a sign-in that is not fresh", ERASE_BODY, 403, true],
  ])(
    "refuses %s with nothing changed",
    async (_case, body, status, staleSignIn) => {
      const { person, id } = await seedAsking();
      if (staleSignIn) {
        signedIn.current = {
          id: adminId,
          role: "ADMIN",
          signedInAt: new Date(Date.now() - STEP_UP_WINDOW_MS),
        };
      }

      const res = await process(eraseRequest(id, body), params(id));

      expect(res.status).toBe(status);
      expect(await statusOf(id)).toBe("PENDING");
      expect(
        await prisma.user.findUnique({
          where: { id: person.id },
          select: { id: true, name: true, email: true },
        }),
      ).toEqual(person);
      expect(await rowsOf(id)).toEqual([]);
    },
  );

  it("leaves one row with the admin, the reason, the request and the account id alone", async () => {
    const { person, id } = await seedAsking();

    expect((await process(eraseRequest(id), params(id))).status).toBe(202);

    const erased = await prisma.user.findUniqueOrThrow({
      where: { id: person.id },
    });
    expect(erased.erasedAt).not.toBeNull();
    const rows = await rowsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorUserId: adminId,
      actorRole: "ADMIN",
      surface: "compliance.manage",
      action: "erasure.process",
      targetKind: "ErasureRequest",
      reason: ERASE_BODY.reason,
      before: null,
    });
    // An exact body: nothing else about the person can slip in.
    expect(rows[0].after).toEqual({
      status: "SUCCEEDED",
      accountId: person.id,
      requestStatus: "IN_PROGRESS",
    });

    // The sweep finishes what is owed; no person acts, so no second row.
    signedIn.current = null;
    await prisma.vendorErasureOutbox.updateMany({
      where: { erasureRequestId: id },
      data: { nextRetryAt: new Date(0), createdAt: new Date(0) },
    });
    await prisma.user.update({
      where: { id: person.id },
      data: { erasedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    });
    await retryModerationEnforcement();
    expect(await statusOf(id)).toBe("COMPLETED");
    expect(await rowsOf(id)).toHaveLength(1);
  });

  it("records an attempt on a closed request as failed, and changes nothing", async () => {
    const { person, id } = await seedAsking();
    await prisma.erasureRequest.update({
      where: { id },
      data: { status: "REJECTED" },
    });

    expect((await process(eraseRequest(id), params(id))).status).toBe(409);

    expect(await statusOf(id)).toBe("REJECTED");
    expect(
      await prisma.user.count({ where: { id: person.id, erasedAt: null } }),
    ).toBe(1);
    expect((await rowsOf(id)).map((row) => row.after)).toEqual([
      { status: "FAILED", code: "ERASURE_REQUEST_CLOSED" },
    ]);
  });
});

describe("refusing a request", () => {
  const refuse = (id: string, body: Record<string, unknown>) =>
    reject(
      new NextRequest("http://localhost/reject", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      params(id),
    );

  it("commits the refusal and its one row together", async () => {
    const { person, id } = await seedAsking();
    expect((await refuse(id, {})).status).toBe(400);
    expect(await rowsOf(id)).toEqual([]);

    expect((await refuse(id, { reason: "Open dispute" })).status).toBe(200);

    expect(await statusOf(id)).toBe("REJECTED");
    expect(await rowsOf(id)).toMatchObject([
      {
        actorUserId: adminId,
        action: "erasure.reject",
        targetKind: "ErasureRequest",
        reason: "Open dispute",
        after: { requestStatus: "REJECTED", accountId: person.id },
      },
    ]);

    // A second refusal changes nothing, so it leaves no row.
    expect((await refuse(id, { reason: "Open dispute" })).status).toBe(409);
    expect(await rowsOf(id)).toHaveLength(1);
  });
});

it("records who reported a breach, with a count of the people and none of their ids", async () => {
  const affected = [randomUUID(), randomUUID()];
  const res = await reportBreach(
    new NextRequest("http://localhost/api/admin/data-breaches", {
      method: "POST",
      body: JSON.stringify({
        affectedUserIds: affected,
        rootCause: `A list of ${PHONE} was sent out`,
        detectedAt: "2026-12-01T03:15:30.000Z",
      }),
    }),
  );
  expect(res.status).toBe(201);
  const { breach } = (await res.json()) as { breach: { id: string } };

  const rows = await rowsOf(breach.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    actorUserId: adminId,
    action: "data-breach.report",
    targetKind: "DataBreach",
    after: { affectedCount: 2, detectedAt: "2026-12-01T03:15:30.000Z" },
  });
  const stored = JSON.stringify(rows[0]);
  for (const kept of [...affected, PHONE]) expect(stored).not.toContain(kept);
});

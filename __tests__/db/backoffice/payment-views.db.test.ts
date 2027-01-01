/**
 * Who of our staff opened one person's payments or earnings, on real Postgres: one row for each open of a screen, none for a
 * refetch, no money in it, administrators only to read it, and gone after a year.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ userId: "", role: "STAFF" }));
vi.mock("../../../lib/auth-helpers", async () => {
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("../../../lib/auth/backoffice-permissions")
  >("../../../lib/auth/backoffice-permissions");
  return {
    requireBackofficeSurface: async (
      surface: Parameters<typeof hasBackofficePermission>[1],
    ) =>
      hasBackofficePermission(gate.role as "ADMIN" | "STAFF", surface)
        ? { session: { user: { id: gate.userId, role: gate.role } } }
        : { error: new Response(null, { status: 403 }) },
  };
});
vi.mock("../../../lib/auth-guard", () => ({
  requireBackofficePage: async () => ({
    session: { user: { id: gate.userId } },
    cap: { role: gate.role, audience: gate.role },
  }),
}));
const report = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/observability/report")>(
    "../../../lib/observability/report",
  )),
  reportSentryError: report,
}));

import { GET as disputeRoute } from "../../../app/api/admin/disputes/[disputeId]/route";
import { GET as earningsRoute } from "../../../app/api/admin/earnings/route";
import { GET as viewsRoute } from "../../../app/api/admin/payment-views/route";
import { GET as paymentRoute } from "../../../app/api/admin/payments/[paymentId]/route";
import { GET as listRoute } from "../../../app/api/admin/payments/route";
import { GET as payoutRoute } from "../../../app/api/admin/payouts/[id]/route";
import { GET as payoutsRoute } from "../../../app/api/admin/payouts/route";
import { GET as sectionRoute } from "../../../app/api/admin/users/[userId]/sections/[section]/route";
import { GET as caseRoute } from "../../../app/api/staff/support-inbox/[caseKey]/route";
import TracePage from "../../../app/dashboard/(backoffice)/[tree]/trace/page";
import {
  VIEW_CASE_HEADER,
  VIEW_ID_HEADER,
} from "../../../lib/backoffice/payment-view-request";
import { scrubUser } from "../../../lib/compliance/erasure/scrub-user";
import prisma from "../../../lib/prisma";
import { pruneAuditLogs } from "../../../scripts/cleanup/prune-audit-logs";
import { seedHost } from "../booking/harness";
import { seedCase, seedUser } from "../seed";

beforeEach(async () => {
  const { userId } = await seedUser();
  Object.assign(gate, { userId, role: "STAFF" });
  report.mockClear();
});

const pay = (userId: string) =>
  prisma.payment.create({
    data: {
      amountPaise: 118_000,
      originalAmountPaise: 118_000,
      paymentMethod: "CARD",
      paymentIntent: `order_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      capturedAt: new Date(),
      legs: { create: { source: "CARD", amountPaise: 118_000 } },
      userId,
    },
    select: { id: true },
  });
async function customer() {
  const { userId } = await seedUser();
  const { email } = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
  });
  return { userId, email, paymentId: (await pay(userId)).id };
}
const request = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${path}`, { headers });
const view = (viewId = randomUUID()) => ({ [VIEW_ID_HEADER]: viewId });

const openPerson = (
  userId: string,
  headers?: Record<string, string>,
  section = "payments",
) =>
  sectionRoute(request("/x", headers), {
    params: Promise.resolve({ userId, section }),
  });
const openPayment = (paymentId: string, headers?: Record<string, string>) =>
  paymentRoute(request("/x", headers), {
    params: Promise.resolve({ paymentId }),
  });
const search = (q: string, headers?: Record<string, string>) =>
  listRoute(request(`/x?search=${encodeURIComponent(q)}`, headers));
const trace = (query: Record<string, string>) =>
  TracePage({
    params: Promise.resolve({ tree: "admin" }),
    searchParams: Promise.resolve(query),
  });

const rowsOf = (customerUserId: string) =>
  prisma.paymentViewLog.findMany({
    where: { customerUserId },
    orderBy: { id: "asc" },
  });
/** The write comes after the answer; this waits for it, or long enough to see that none comes. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 150));

it("each screen that shows one customer's payments writes who, whose, when and where, and no money", async () => {
  const { userId, email, paymentId } = await customer();
  await openPerson(userId, view());
  await settled();
  await search(email, view());
  await settled();
  await openPayment(paymentId, view());
  await settled();
  await trace({ kind: "payment", id: paymentId });
  await settled();
  await trace({ kind: "user", id: userId });
  await settled();
  const rows = await rowsOf(userId);
  expect(rows.map((r) => r.screen)).toEqual([
    "person",
    "search",
    "payment",
    "trace",
    "trace",
  ]);
  expect(Object.keys(rows[0]).sort()).toEqual([
    "actorUserId",
    "caseId",
    "customerUserId",
    "id",
    "screen",
    "viewId",
    "viewedAt",
  ]);
  for (const row of rows) {
    expect(row.actorUserId).toBe(gate.userId);
    expect(Math.abs(Date.now() - row.viewedAt.getTime())).toBeLessThan(60_000);
  }
});

it("a case's payment panel names the case, and so does a page opened from it", async () => {
  const { userId, paymentId } = await customer();
  const { id: caseId } = await seedCase(userId);
  await prisma.supportCaseSubject.create({
    data: { caseId, subjectType: "PAYMENT", subjectId: paymentId },
  });
  const answer = await caseRoute(request("/x", view()), {
    params: Promise.resolve({ caseKey: `c_${caseId}` }),
  });
  expect(answer.status).toBe(200);
  await settled();
  await openPayment(paymentId, { ...view(), [VIEW_CASE_HEADER]: caseId });
  await settled();
  await trace({ kind: "payment", id: paymentId, case: caseId });
  await settled();
  expect((await rowsOf(userId)).map((r) => [r.screen, r.caseId])).toEqual([
    ["case", caseId],
    ["payment", caseId],
    ["trace", caseId],
  ]);
});

it("the page of one payment dispute names whose payment it is, and the case it was opened from", async () => {
  const { userId, paymentId } = await customer();
  const { id: caseId } = await seedCase(userId);
  const { id: disputeId } = await prisma.dispute.create({
    data: {
      disputeId: `disp_${randomUUID().slice(0, 14)}`,
      paymentId,
      amountPaise: 118_000,
      reason: "fraudulent",
      paymentGateway: "RAZORPAY",
      status: "NEEDS_RESPONSE",
    },
    select: { id: true },
  });
  const answer = await disputeRoute(
    request("/x", { ...view(), [VIEW_CASE_HEADER]: caseId }),
    { params: Promise.resolve({ disputeId }) },
  );
  expect(answer.status).toBe(200);
  await settled();
  expect((await rowsOf(userId)).map((r) => [r.screen, r.caseId])).toEqual([
    ["dispute", caseId],
  ]);
});

it("each screen that shows one expert's earnings or payouts names the expert, and a list of several nobody", async () => {
  const buyer = await customer();
  const expert = async () => {
    const { userId, expertProfileId } = await seedHost();
    const { email } = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const payout = await prisma.expertPayout.create({
      data: {
        expertProfileId,
        amountPaise: 80_000,
        provider: "RAZORPAY",
        method: "BANK_TRANSFER",
        idempotencyKey: randomUUID(),
      },
      select: { id: true },
    });
    await prisma.expertEarnings.create({
      data: {
        expertProfileId,
        paymentId: (await pay(buyer.userId)).id,
        grossAmountPaise: 100_000,
        platformFeePaise: 20_000,
        expertSharePaise: 80_000,
        status: "HELD",
      },
    });
    return { userId, email, payoutId: payout.id };
  };
  const a = await expert();
  const b = await expert();
  const bare = await seedHost();
  for (const read of [
    () => openPerson(a.userId, view(), "expert"),
    () => earningsRoute(request(`/x?expertUserId=${a.userId}`, view())),
    () =>
      payoutsRoute(request(`/x?search=${encodeURIComponent(a.email)}`, view())),
    () =>
      payoutRoute(request("/x", view()), {
        params: Promise.resolve({ id: a.payoutId }),
      }),
    () => earningsRoute(request("/x?limit=2", view())),
    () => payoutsRoute(request("/x?limit=2", view())),
    () => openPerson(bare.userId, view(), "expert"),
  ]) {
    expect((await read()).status).toBe(200);
    await settled();
  }
  expect((await rowsOf(a.userId)).map((r) => r.screen)).toEqual([
    "expert",
    "earnings",
    "payouts",
    "payout",
  ]);
  for (const id of [b.userId, bare.userId])
    expect(await rowsOf(id)).toEqual([]);
});

it("a refetch by the same open screen writes nothing; a second open does, and so does a read that names none", async () => {
  const { userId, paymentId } = await customer();
  const open = view();
  for (let i = 0; i < 3; i++) await openPayment(paymentId, open);
  await settled();
  expect(await rowsOf(userId)).toHaveLength(1);
  await openPayment(paymentId, view());
  await settled();
  expect(await rowsOf(userId)).toHaveLength(2);
  await openPayment(paymentId);
  await openPayment(paymentId, { [VIEW_ID_HEADER]: "not an id" });
  await settled();
  expect(await rowsOf(userId)).toHaveLength(4);
  // The same id sent again on a later day is logged again.
  const [first] = await rowsOf(userId);
  await prisma.paymentViewLog.update({
    where: { id: first.id },
    data: { viewedAt: new Date(Date.now() - 86_400_000) },
  });
  for (let i = 0; i < 2; i++) await openPayment(paymentId, open);
  await settled();
  expect(await rowsOf(userId)).toHaveLength(5);
  // One screen that goes from one customer to the next opens each of them.
  const other = await customer();
  await openPayment(other.paymentId, open);
  await settled();
  expect(await rowsOf(other.userId)).toHaveLength(1);
});

it("a list of several people's payments and a person without any are no one's history", async () => {
  const a = await customer();
  const b = await customer();
  await listRoute(request("/x?limit=2", view()));
  await search("1180", view());
  const nobody = await seedUser();
  await openPerson(nobody.userId, view());
  await settled();
  for (const id of [a.userId, b.userId, nobody.userId]) {
    expect(await rowsOf(id)).toEqual([]);
  }
});

it("while the log can't be written, as before its migration runs, staff still see the page and it is reported once", async () => {
  const { userId, paymentId } = await customer();
  await prisma.$executeRaw`ALTER TABLE "PaymentViewLog" RENAME TO "PaymentViewLogAway"`;
  try {
    expect((await openPayment(paymentId, view())).status).toBe(200);
    await settled();
    expect((await openPerson(userId, view())).status).toBe(200);
    await settled();
    gate.role = "ADMIN";
    expect((await viewsRoute(request("/x"))).status).toBe(500);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "PaymentViewLogAway" RENAME TO "PaymentViewLog"`;
  }
  const lost = report.mock.calls.filter(
    ([, options]) => options.op === "payment-view-log",
  );
  expect(lost).toHaveLength(1);
  await openPayment(paymentId, view());
  await settled();
  expect(await rowsOf(userId)).toHaveLength(1);
});

it("only an administrator reads it, by customer and by member of staff", async () => {
  const a = await customer();
  const b = await customer();
  const asha = gate.userId;
  const { id: caseId } = await seedCase(a.userId);
  await openPayment(a.paymentId, { ...view(), [VIEW_CASE_HEADER]: caseId });
  await openPayment(b.paymentId, view());
  gate.userId = (await seedUser()).userId;
  await openPayment(a.paymentId, view());
  await settled();
  expect((await viewsRoute(request("/x"))).status).toBe(403);

  gate.role = "ADMIN";
  const read = async (query: Record<string, string>) => {
    const res = await viewsRoute(request(`/x?${new URLSearchParams(query)}`));
    return (await res.json()).views as {
      staff: { id: string };
      customer: { id: string; email: string };
      supportCase: { key: string } | null;
    }[];
  };
  const byEmail = await read({ customer: a.email });
  expect(byEmail.map((r) => r.staff.id).sort()).toEqual(
    [asha, gate.userId].sort(),
  );
  expect(byEmail.find((r) => r.staff.id === asha)?.supportCase?.key).toBe(
    `c_${caseId}`,
  );
  const byStaff = await read({ actorUserId: asha });
  expect(byStaff.map((r) => r.customer.id).sort()).toEqual(
    [a.userId, b.userId].sort(),
  );
  expect(await read({ customer: a.userId, actorUserId: asha })).toHaveLength(1);
  expect(await read({ customer: "nobody@example.test" })).toEqual([]);
  expect(
    await read({ customer: `${"a".repeat(64)}@${"b".repeat(255)}` }),
  ).toEqual([]);
});

it("after an erasure the row stays for its year and names nobody", async () => {
  const { userId, email, paymentId } = await customer();
  await openPayment(paymentId, view());
  await settled();
  await scrubUser(prisma, userId);
  gate.role = "ADMIN";
  const res = await viewsRoute(request(`/x?customer=${userId}`));
  const body = await res.json();
  expect(body.views).toHaveLength(1);
  expect(body.views[0].customer.name).toMatch(/^Erased User/);
  expect(JSON.stringify(body)).not.toContain(email);
});

it("the audit prune deletes it after one year, to the day", async () => {
  const { userId, paymentId } = await customer();
  for (let i = 0; i < 2; i++) await openPayment(paymentId, view());
  await settled();
  const [old, recent] = await rowsOf(userId);
  const yearAgo = new Date();
  yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
  const at = (ms: number) => new Date(yearAgo.getTime() + ms);
  await prisma.paymentViewLog.update({
    where: { id: old.id },
    data: { viewedAt: at(-60_000) },
  });
  await prisma.paymentViewLog.update({
    where: { id: recent.id },
    data: { viewedAt: at(3_600_000) },
  });
  // A reused database can hold older rows too, so only this customer's are judged.
  expect((await pruneAuditLogs()).paymentViewsDeleted).toBeGreaterThan(0);
  expect((await rowsOf(userId)).map((r) => r.id)).toEqual([recent.id]);
});

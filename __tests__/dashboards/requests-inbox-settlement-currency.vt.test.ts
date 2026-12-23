/**
 * @vitest-environment node
 */

/**
 * No plan or Payment row stores a currency, yet every Requests row and each
 * payment it presents names INR. Stored rows go through the inbox's real query
 * (projected onto a mocked Prisma), so a mapper that reads a dropped column fails.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks.vt")>(
      "../fixtures/requests-inbox-mocks.vt",
    )
  ).inboxPrismaModule(),
);

import prisma from "@/lib/prisma";
import { readRequestsInbox } from "@/lib/data/requests-inbox";
import type { InboxType } from "@/lib/dashboard/requests-inbox-state";
import { projectRow } from "../fixtures/prisma-projection";
import {
  CP,
  NOW,
  awaitingConsultation,
  awaitingTrial,
  paidUnallocatedSubscription,
  serve,
} from "../fixtures/requests-inbox.vt";

type Row = Record<string, unknown>;
const m = prisma as unknown as Record<string, Record<string, Mock>>;

function serveProjected(model: string, rows: Parameters<typeof serve>[0]) {
  const s = serve(rows);
  m[model].findMany.mockImplementation(async (args: Row) =>
    (await s.findMany(args as never)).map((r) => projectRow(r, args)),
  );
  m[model].count.mockImplementation(s.count);
}

beforeEach(() => {
  serveProjected("consultation", [awaitingConsultation]);
  serveProjected("mentorship", [paidUnallocatedSubscription]);
  serveProjected("trial", [awaitingTrial]);
  m.orgMembership.findMany.mockResolvedValue([]);
});

it.each([
  ["consultation", 1],
  ["subscription", 1],
  ["trial", 0],
] as const)(
  "a %s row and each of its %i payments name INR",
  async (type: InboxType, paymentCount: number) => {
    const { rows } = await readRequestsInbox({
      expertProfileId: CP,
      type,
      sort: "priority",
      page: 1,
      now: NOW,
    });
    const [row] = JSON.parse(JSON.stringify(rows)) as {
      currency: string;
      presentation: { payments: { currency: string }[] };
    }[];
    expect(row.currency).toBe("INR");
    expect(row.presentation.payments.map((p) => p.currency)).toEqual(
      Array(paymentCount).fill("INR"),
    );
  },
);

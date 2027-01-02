/**
 * @vitest-environment node
 */

/**
 * The queue counts route: the badge call issues one `count` per badge queue,
 * the Home call (`detail=1`) one aggregate per queue with its count and oldest
 * item together, and each statement filters by the predicate its list uses.
 * The system backlog is many tables, so Home counts it with the Backlog tab's
 * own count statements, in the same transaction.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET } from "@/app/api/backoffice/nav-counts/route";
import {
  HELD_REFERRAL_WHERE,
  OPEN_BREACH_WHERE,
  OPEN_DISPUTE_WHERE,
  OPEN_ERASURE_WHERE,
  OPEN_PRODUCT_REPORT_WHERE,
  ORG_AWAITING_VERIFICATION_WHERE,
  PARKED_CAPTURE_WHERE,
  PENDING_EXPERT_VERIFICATION_WHERE,
  PENDING_REPORT_WHERE,
  REPORTED_PRODUCT_WHERE,
  STUCK_AUTO_REFUND_WHERE,
} from "@/lib/backoffice/queue-predicates";
import {
  productFiltersSchema,
  productsWhere,
} from "@/lib/backoffice/products-read";
import { navCountsSchema, QUEUE_KEYS, QUEUES } from "@/lib/backoffice/queues";
import { needsHumanWhere } from "@/lib/booking/misses";

const NOW = new Date("2026-12-09T06:30:00.000Z");
const OLDEST = new Date("2026-12-01T00:00:00.000Z");

type Statement = {
  model: string;
  op: "count" | "aggregate" | "groupBy" | "raw";
  args: {
    where?: unknown;
    _count?: unknown;
    _min?: Record<string, true>;
    by?: string[];
  };
};

const mockViewer = vi.hoisted(() => ({ role: "ADMIN" }));
const mockStatements: Statement[] = vi.hoisted(() => []);
const mockSize: Record<string, number> = {};
const mockTransaction = vi.hoisted(() => vi.fn());
const mockRefundItems: { createdAt: Date }[] = vi.hoisted(() => []);

vi.mock("@/lib/auth-helpers", () => ({
  BACKOFFICE_FORBIDDEN_MESSAGE: "forbidden",
  requireApiAuth: async () => ({
    session: { user: { id: "op-1", role: mockViewer.role } },
  }),
}));
vi.mock("@/lib/backoffice/needs-human", () => ({
  readRefundNeedsHuman: async () => mockRefundItems,
}));
vi.mock("@/lib/prisma", () => {
  const model = (name: string) => {
    const statement =
      (op: Statement["op"]) =>
      (args: Statement["args"]): Statement => {
        const made = { model: name, op, args };
        mockStatements.push(made);
        return made;
      };
    return {
      count: statement("count"),
      aggregate: statement("aggregate"),
      groupBy: statement("groupBy"),
      // The inbox's statutory arm compares against a column reference.
      fields: { statutoryDueAt: "statutoryDueAt" },
    };
  };
  const db = new Proxy<Record<string, unknown>>(
    {},
    {
      get: (target, prop: string) => {
        if (prop === "$transaction") return mockTransaction;
        if (prop === "$queryRaw") {
          return (): Statement => {
            const made: Statement = { model: "$queryRaw", op: "raw", args: {} };
            mockStatements.push(made);
            return made;
          };
        }
        target[prop] ??= model(prop);
        return target[prop];
      },
    },
  );
  return { __esModule: true, default: db };
});

/** What the database would answer for one statement. */
function answer(statement: Statement): unknown {
  const size = mockSize[statement.model] ?? 0;
  if (statement.op === "count") return size;
  if (statement.op === "raw") return [{ total: mockSize.$queryRaw ?? 0 }];
  if (
    statement.op === "groupBy" &&
    statement.model === "digitalProductReport"
  ) {
    // One group per reported product, however many open reports each carries.
    return Array.from({ length: size }, (_, i) => ({
      productId: `product-${i}`,
      _min: { createdAt: new Date(OLDEST.getTime() + i * 86_400_000) },
    }));
  }
  if (statement.op === "groupBy") {
    return [
      {
        status: "UNDER_REVIEW",
        _count: { _all: 1 },
        _min: {
          dueAt: new Date("2026-12-02T00:00:00.000Z"),
          createdAt: OLDEST,
        },
      },
      {
        status: "NEEDS_RESPONSE",
        _count: { _all: 2 },
        _min: {
          dueAt: new Date("2026-12-11T00:00:00.000Z"),
          createdAt: new Date("2026-12-05T00:00:00.000Z"),
        },
      },
    ];
  }
  const [field] = Object.keys(statement.args._min ?? {});
  return {
    _count: { _all: size },
    _min: { [field]: size > 0 ? OLDEST : null },
  };
}

const call = async (query: string) => {
  const res = await GET(
    new NextRequest(`http://test/api/backoffice/nav-counts?${query}`),
  );
  return { res, body: navCountsSchema.parse(await res.json()) };
};

const statementFor = (model: string) =>
  mockStatements.filter((s) => s.model === model);

beforeEach(() => {
  // Only the clock is fixed; promises and timers run as usual.
  vi.useFakeTimers({
    now: NOW,
    toNotFake: [
      "nextTick",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "performance",
    ],
  });
  mockViewer.role = "ADMIN";
  mockStatements.length = 0;
  mockRefundItems.length = 0;
  for (const key of Object.keys(mockSize)) delete mockSize[key];
  mockTransaction.mockReset();
  mockTransaction.mockImplementation(async (reads: Statement[]) =>
    reads.map(answer),
  );
});
afterEach(() => vi.useRealTimers());

describe("the badge call", () => {
  it("counts only the badge queues, one count each, in one transaction", async () => {
    mockSize.moderationReport = 2;
    mockSize.digitalProduct = 3;
    mockSize.expertProfileVerification = 1;
    mockSize.organization = 4;
    const { res, body } = await call("tree=admin");

    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockStatements.every((s) => s.op === "count")).toBe(true);
    expect(mockStatements.map((s) => s.model)).toEqual([
      "supportCase",
      "moderationReport",
      "digitalProduct",
      "expertProfileVerification",
      "organization",
      "blogSubmission",
      "dispute",
      "expertPayout",
      "erasureRequest",
      "dataBreach",
    ]);
    expect(body.queues).toBeUndefined();
    // Reported products count in the Moderation badge; organizations in Verification.
    expect(body.counts.moderation).toBe(5);
    expect(body.counts.verification).toBe(5);
  });

  it("counts the products with an open report, as the list the badge opens does, not the reports", async () => {
    await call("tree=admin");
    expect(statementFor("digitalProductReport")).toEqual([]);
    expect(statementFor("digitalProduct")[0].args).toEqual({
      where: REPORTED_PRODUCT_WHERE,
    });
    expect(REPORTED_PRODUCT_WHERE).toEqual({
      reports: { some: OPEN_PRODUCT_REPORT_WHERE },
    });
    expect(OPEN_PRODUCT_REPORT_WHERE).toEqual({ resolvedAt: null });
    // The reported view's own total counts products under the same predicate.
    expect(productsWhere(productFiltersSchema.parse({}))).toEqual({
      AND: [REPORTED_PRODUCT_WHERE],
    });
  });
});

describe("the Home call (detail=1)", () => {
  it("reads each queue's count and oldest item in one statement, never two", async () => {
    await call("tree=admin&detail=1");

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    // The system backlog's counts follow the queue aggregates; they are checked below.
    const aggregates = mockStatements.slice(0, QUEUE_KEYS.length - 2);
    expect(aggregates.some((s) => s.op === "count")).toBe(false);
    expect(
      mockStatements
        .slice(aggregates.length)
        .every((s) => s.op !== "aggregate"),
    ).toBe(true);
    expect(mockTransaction.mock.calls[0][0]).toHaveLength(
      mockStatements.length,
    );
    // Every Prisma-counted queue, once; refunds are filtered in code and read apart.
    // Reported products are counted as the groups of their open reports.
    const isReportedProducts = (s: Statement) =>
      s.model === "digitalProductReport";
    expect(aggregates.filter(isReportedProducts).map((s) => s.args.by)).toEqual(
      [["productId"]],
    );
    for (const statement of aggregates.filter((s) => !isReportedProducts(s))) {
      expect(statement.args._count).toEqual({ _all: true });
    }
    for (const statement of aggregates) {
      expect(Object.keys(statement.args._min ?? {})).not.toHaveLength(0);
    }
    // Two inbox views are two queues; every other model is read once.
    const perModel = new Map<string, number>();
    for (const s of aggregates) {
      perModel.set(s.model, (perModel.get(s.model) ?? 0) + 1);
    }
    expect(perModel.get("supportCase")).toBe(2);
    perModel.delete("supportCase");
    expect([...perModel.values()].every((n) => n === 1)).toBe(true);
  });

  it("filters every queue by the predicate its list uses", async () => {
    await call("tree=admin&detail=1");
    const where = (model: string) => statementFor(model)[0].args.where;
    expect(where("moderationReport")).toEqual(PENDING_REPORT_WHERE);
    expect(where("digitalProductReport")).toEqual(OPEN_PRODUCT_REPORT_WHERE);
    expect(where("expertProfileVerification")).toEqual(
      PENDING_EXPERT_VERIFICATION_WHERE,
    );
    expect(where("organization")).toEqual(ORG_AWAITING_VERIFICATION_WHERE);
    expect(where("blogSubmission")).toEqual({ status: "SUBMITTED" });
    expect(where("appointmentOccurrence")).toEqual(needsHumanWhere(NOW));
    expect(where("dispute")).toEqual(OPEN_DISPUTE_WHERE);
    expect(where("expertPayout")).toEqual({ status: "PENDING" });
    expect(where("referral")).toEqual(HELD_REFERRAL_WHERE);
    expect(where("erasureRequest")).toEqual(OPEN_ERASURE_WHERE);
    expect(where("dataBreach")).toEqual(OPEN_BREACH_WHERE);
  });

  it("answers each queue's count and oldest time, and sums the badges from them", async () => {
    mockSize.moderationReport = 2;
    mockSize.digitalProductReport = 3;
    mockSize.referral = 1;
    mockSize.appointmentOccurrence = 6;
    mockRefundItems.push(
      { createdAt: new Date("2026-12-08T00:00:00.000Z") },
      { createdAt: new Date("2026-12-03T00:00:00.000Z") },
    );
    const { body } = await call("tree=admin&detail=1");

    expect(body.queues?.reports).toEqual({
      count: 2,
      oldestAt: OLDEST.toISOString(),
    });
    // Three products carry open reports: the tile counts the products and dates the oldest report.
    expect(body.queues?.productReports).toEqual({
      count: 3,
      oldestAt: OLDEST.toISOString(),
    });
    expect(body.queues?.sessions?.count).toBe(6);
    expect(body.queues?.heldReferrals?.count).toBe(1);
    expect(body.queues?.erasures).toEqual({ count: 0, oldestAt: null });
    expect(body.queues?.refunds).toEqual({
      count: 2,
      oldestAt: "2026-12-03T00:00:00.000Z",
    });
    expect(body.counts.moderation).toBe(5);
    expect(body.counts.refunds).toBe(2);
    // Queues with no badge add to none.
    expect(Object.keys(body.counts).sort()).toEqual([
      "blogSubmissions",
      "compliance",
      "disputes",
      "moderation",
      "payouts",
      "refunds",
      "support",
      "verification",
    ]);
  });

  it("reads open disputes in one grouped statement and takes the respond-by date from those awaiting a response", async () => {
    const { body } = await call("tree=admin&detail=1");
    const [statement] = statementFor("dispute");
    expect(statement.op).toBe("groupBy");
    expect(statement.args.by).toEqual(["status"]);
    expect(body.queues?.disputes).toEqual({
      count: 3,
      oldestAt: OLDEST.toISOString(),
      // The dispute under review is past its date but owes no response.
      respondBy: "2026-12-11T00:00:00.000Z",
    });
    expect(body.counts.disputes).toBe(3);
  });

  it("counts the system backlog with the Backlog tab's own predicates, one count per table, in the same transaction", async () => {
    mockSize.emailOutbox = 4;
    mockSize.webhookEvent = 2;
    mockSize.parkedCapture = 1;
    mockSize.$queryRaw = 3;
    const { body } = await call("tree=admin&detail=1");

    const counts = mockStatements.filter(
      (s) => s.op === "count" || s.op === "raw",
    );
    expect(counts.map((s) => s.model)).toEqual([
      "payment",
      "payment",
      "walletTopUp",
      "parkedCapture",
      "payment",
      "refund",
      "$queryRaw",
      "$queryRaw",
      "expertPayout",
      "organizationPayout",
      "organizationInvoice",
      "dispute",
      "webhookEvent",
      "emailOutbox",
      "notificationOutbox",
    ]);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    // The same `where` the tab's rows are read with.
    expect(counts[1].args.where).toEqual(PARKED_CAPTURE_WHERE);
    expect(counts[4].args.where).toEqual(STUCK_AUTO_REFUND_WHERE);
    expect(counts[3].args.where).toEqual({
      status: { in: ["OPEN", "REFUND_PENDING"] },
    });
    expect(counts[11].args.where).toEqual({
      isProcessed: false,
      receivedAt: { lte: new Date(NOW.getTime() - 60 * 60 * 1000) },
    });
    expect(body.queues?.systemBacklog).toEqual({ count: 13, oldestAt: null });
    expect(QUEUES.systemBacklog.path).toBe("system-jobs?tab=backlog");
    // It is a Home tile only: no badge counts it.
    expect(QUEUES.systemBacklog.badge).toBeUndefined();
  });

  it("leaves the system backlog out of the badge call", async () => {
    await call("tree=admin");
    expect(mockStatements.some((s) => s.op === "raw")).toBe(false);
    expect(statementFor("emailOutbox")).toHaveLength(0);
    expect(statementFor("webhookEvent")).toHaveLength(0);
  });

  it("answers only the queues the staff console can open", async () => {
    mockViewer.role = "STAFF";
    const { body } = await call("tree=staff&detail=1");
    expect(Object.keys(body.queues ?? {}).sort()).toEqual(
      QUEUE_KEYS.filter((key) =>
        [
          "support",
          "supportAtRisk",
          "reports",
          "productReports",
          "expertVerification",
          "blogSubmissions",
          "sessions",
        ].includes(key),
      ).sort(),
    );
    for (const model of [
      "organization",
      "referral",
      "erasureRequest",
      "dataBreach",
      // Staff can't answer a dispute or approve a payout, so neither is counted.
      "dispute",
      "expertPayout",
      // The system backlog is admin's.
      "emailOutbox",
      "webhookEvent",
      "parkedCapture",
    ]) {
      expect(statementFor(model)).toHaveLength(0);
    }
  });
});

it("every queue names the surfaces its count needs and a list to open", () => {
  for (const key of QUEUE_KEYS) {
    expect(QUEUES[key].surfaces.length).toBeGreaterThan(0);
    expect(QUEUES[key].path).not.toMatch(/^\//);
  }
});

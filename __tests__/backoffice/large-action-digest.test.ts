/**
 * @jest-environment node
 */

/**
 * The daily large-action digest: the previous IST day's money actions of
 * ₹10,000 or more and refunds above ₹5,000, read from the ops log and mailed
 * once per admin and day through deliver().
 */
import fs from "node:fs";
import path from "node:path";

type Row = Record<string, unknown>;
const mockOps: Row[] = [];
const mockOutbox: Row[] = [];
const mockAdmins = ["admin-1"];

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: {
      findMany: jest.fn(
        async ({
          where,
        }: {
          where: {
            action: { in: string[] };
            createdAt: { gte: Date; lt: Date };
          };
        }) =>
          mockOps.filter(
            (r) =>
              where.action.in.includes(r.action as string) &&
              (r.createdAt as Date) >= where.createdAt.gte &&
              (r.createdAt as Date) < where.createdAt.lt,
          ),
      ),
    },
    user: {
      findMany: jest.fn(async () => mockAdmins.map((id) => ({ id }))),
    },
    emailOutbox: {
      findMany: jest.fn(async ({ where }: { where: Row }) =>
        mockOutbox.filter(
          (r) =>
            r.emailType === where.emailType && r.entityRef === where.entityRef,
        ),
      ),
    },
  },
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, run: () => unknown) => run(),
}));
jest.mock("../../lib/email/preferences", () => ({
  loadEmailRecipients: async (ids: string[]) =>
    ids.map((userId) => ({
      userId,
      category: null,
      email: `${userId}@example.com`,
      name: "Asha",
      zone: "Asia/Kolkata",
      allowed: true,
      unsubscribeUrl: null,
    })),
}));
jest.mock("../../lib/email/render", () => ({
  renderEmail: async (element: unknown) => {
    const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
    return { html: renderToStaticMarkup(element), text: "" };
  },
}));
const mockDeliver = jest.fn(
  async (
    message: { to: string; deliveryPolicy?: { userId: string } },
    emailType: string,
    opts: { entityRef: string },
  ) => {
    mockOutbox.push({
      emailType,
      entityRef: opts.entityRef,
      deliveryUserId: message.deliveryPolicy?.userId,
    });
    return { success: true, staged: true };
  },
);
jest.mock("../../lib/email/deliver", () => ({
  deliver: (...a: Parameters<typeof mockDeliver>) => mockDeliver(...a),
}));
const mockReport = jest.fn();
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => mockReport(...a),
}));

import {
  LARGE_ACTION_DOORS,
  runLargeActionDigest,
} from "../../lib/backoffice/large-action-digest";

// 08:30 IST on 16 Dec: the digest covers 15 Dec, 2026-12-14T18:30Z to 2026-12-15T18:30Z.
const NOW = new Date("2026-12-16T03:00:00.000Z");
const YESTERDAY = new Date("2026-12-15T06:00:00.000Z");

function op(action: string, sides: Row, createdAt = YESTERDAY): Row {
  return {
    id: `op-${mockOps.length + 1}`,
    createdAt,
    action,
    actorRole: "ADMIN",
    targetKind: "Payment",
    targetId: `pay-${mockOps.length + 1}`,
    reason: "Customer asked",
    before: null,
    after: null,
    actor: { name: "Asha" },
    ...sides,
  };
}

const refund = (paise: number, at?: Date) =>
  op("refund.issue", { after: { amountRefundedPaise: paise } }, at);

beforeEach(() => {
  jest.clearAllMocks();
  mockOps.length = 0;
  mockOutbox.length = 0;
});

it("lists yesterday's money actions of ₹10,000 or more and refunds above ₹5,000, and nothing else", async () => {
  mockOps.push(
    refund(1_200_000),
    op("support.refund.review", { after: { movedPaise: 600_000 } }),
    op("wallet.adjust", { after: { amountPaise: -1_500_000 } }),
    // Not a refund and under ₹10,000; a refund at the STAFF limit exactly.
    op("payout.approve", { before: { amountPaise: 600_000 } }),
    refund(500_000),
    // Outside the day.
    refund(2_000_000, new Date("2026-12-15T18:30:00.000Z")),
    refund(2_000_000, new Date("2026-12-14T18:29:59.999Z")),
  );

  const run = await runLargeActionDigest(NOW);

  expect(run).toMatchObject({ day: "2026-12-15", actions: 3, sent: 1 });
  expect(mockDeliver).toHaveBeenCalledTimes(1);
  const [message, emailType, opts] = mockDeliver.mock.calls[0];
  expect(emailType).toBe("LARGE_ACTION_DIGEST");
  expect(opts.entityRef).toBe("large-action-digest:2026-12-15");
  const sent = message as unknown as {
    to: string;
    subject: string;
    html: string;
  };
  expect(sent.to).toBe("admin-1@example.com");
  expect(sent.subject).toBe("3 large money actions on 2026-12-15");
  for (const amount of ["₹12,000.00", "₹6,000.00", "₹15,000.00"]) {
    expect(sent.html).toContain(amount);
  }
  expect(sent.html).not.toContain("₹20,000");
  expect(sent.html).not.toContain("Consultant payout approved");
  expect(sent.html).toContain("since=2026-12-15&amp;until=2026-12-15");
  expect(mockReport).not.toHaveBeenCalled();
});

it("sends nothing on a day with no qualifying action", async () => {
  mockOps.push(refund(400_000), refund(3_000_000, NOW));

  const run = await runLargeActionDigest(NOW);

  expect(run).toMatchObject({ actions: 0, sent: 0 });
  expect(mockDeliver).not.toHaveBeenCalled();
  expect(mockOutbox).toEqual([]);
});

it("does not send twice for one day", async () => {
  mockOps.push(refund(1_500_000));

  expect(await runLargeActionDigest(NOW)).toMatchObject({ sent: 1 });
  expect(await runLargeActionDigest(NOW)).toMatchObject({
    sent: 0,
    alreadySent: 1,
  });
  expect(mockDeliver).toHaveBeenCalledTimes(1);
  expect(mockOutbox).toHaveLength(1);
});

it("reads only actions some ops door writes", () => {
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(full);
      // The digest's own table names every slug; it is not a door.
      return entry.name.endsWith(".ts") &&
        entry.name !== "large-action-digest.ts"
        ? [fs.readFileSync(full, "utf8")]
        : [];
    });
  const code = ["app/api", "lib"]
    .flatMap((dir) => sources(path.join(__dirname, "../..", dir)))
    .join("\n");
  // Two doors name their action from the body: `payout.${action}` and `orgPayout.resolve-${outcome}`.
  const written = (slug: string) =>
    code.includes(`"${slug}"`) ||
    /^payout\.resolve-(not-)?paid$/.test(slug) ||
    /^orgPayout\.resolve-(not-)?paid$/.test(slug) ||
    slug === "payout.approve";
  expect(LARGE_ACTION_DOORS.filter((slug) => !written(slug))).toEqual([]);
});

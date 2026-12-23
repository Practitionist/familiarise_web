/**
 * The raw statements that bind or mint ids run against today's text id columns and against uuid ones,
 * as every id column becomes at the UUIDv7 cutover. Each statement is captured from its real function,
 * then run twice: on the public tables, and on session temp tables of the same columns with uuid ids,
 * which shadow the public ones because Postgres searches pg_temp first.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { Client } from "pg";
import { assertDisposableDatabase } from "./guard";
import {
  stampConsultantPayoutsReconciled,
  stampOrgPayoutsReconciled,
} from "@/lib/payments/payouts/reconcile-cursor";
import { stampRefundsOwed } from "@/lib/payments/operations/refund-owed";
import { readProductReviewsAfter } from "@/lib/data/digital-product-reviews";
import { insertReviewForOpenedPurchaseTx } from "@/lib/digital-products/reviews";
import { materialiseParkedCaptures } from "@/lib/payments/webhooks/unapplied-capture";

const mockCaptured: Prisma.Sql[] = [];
function mockCapture(
  first: TemplateStringsArray | Prisma.Sql,
  ...values: unknown[]
): Prisma.Sql {
  const sql = Array.isArray(first)
    ? Prisma.sql(first as TemplateStringsArray, ...values)
    : (first as Prisma.Sql);
  mockCaptured.push(sql);
  return sql;
}
const mockDb = await vi.hoisted(async () => {
  const { Prisma } = await import("@prisma/client");
  return {
    $queryRaw: async (
      first: TemplateStringsArray | Prisma.Sql,
      ...values: unknown[]
    ) => {
      mockCapture(first, ...values);
      return [];
    },
    $executeRaw: async (
      first: TemplateStringsArray | Prisma.Sql,
      ...values: unknown[]
    ) => {
      mockCapture(first, ...values);
      return 0;
    },
  };
});
// Lazy: the factory runs at import, before `mockDb` is initialised.
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: (...args: Parameters<typeof mockDb.$queryRaw>) =>
      mockDb.$queryRaw(...args),
    $executeRaw: (...args: Parameters<typeof mockDb.$executeRaw>) =>
      mockDb.$executeRaw(...args),
  },
}));

const ID = "0193a8b2-5c4e-7abc-8def-0123456789ab";
const OTHER = "0193a8b2-5c4e-7abc-8def-0123456789ac";

/** The id columns each statement compares or fills, retyped to uuid in the shadow. */
const SHADOWS: Record<string, string[]> = {
  ExpertPayout: ["id"],
  OrganizationPayout: ["id"],
  Payment: ["id"],
  DigitalProductPurchase: ["id", "productId", "buyerId"],
  DigitalProductReview: ["id", "productId", "buyerId", "purchaseId"],
  ParkedCapture: ["id"],
};

async function captureStatements(): Promise<Prisma.Sql[]> {
  mockCaptured.length = 0;
  const tx = mockDb as never;
  await stampConsultantPayoutsReconciled([ID]);
  await stampOrgPayoutsReconciled([ID]);
  await stampRefundsOwed(tx, [
    { paymentId: ID, key: "owed:db-tier", amountPaise: 100, reason: "TEST" },
  ]);
  await readProductReviewsAfter(ID, `1700000000000~${OTHER}`);
  await insertReviewForOpenedPurchaseTx(tx, {
    productId: ID,
    buyerId: OTHER,
    rating: 5,
    body: null,
  });
  await materialiseParkedCaptures(tx, ["pay_dbtier_ids"]);
  return [...mockCaptured];
}

let client: Client;
let statements: Prisma.Sql[];

beforeAll(async () => {
  assertDisposableDatabase();
  statements = await captureStatements();
  client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

it("captures one statement per function", () => {
  expect(statements).toHaveLength(6);
});

/** Runs every captured statement in one rolled-back transaction, after `prepare`; returns how many ran. */
async function runAll(prepare: () => Promise<void>): Promise<number> {
  let ran = 0;
  await client.query("BEGIN");
  try {
    await prepare();
    for (const sql of statements) {
      await client.query(sql.text, sql.values);
      ran++;
    }
  } finally {
    await client.query("ROLLBACK");
  }
  return ran;
}

it("runs each statement against text id columns", async () => {
  expect(await runAll(async () => {})).toBe(statements.length);
});

it("runs each statement against uuid id columns", async () => {
  const shadow = async () => {
    for (const [table, columns] of Object.entries(SHADOWS)) {
      await client.query(
        `CREATE TEMP TABLE "${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING INDEXES)`,
      );
      const retype = columns
        .map((c) => `ALTER COLUMN "${c}" TYPE uuid USING "${c}"::uuid`)
        .join(", ");
      await client.query(`ALTER TABLE pg_temp."${table}" ${retype}`);
    }
  };
  expect(await runAll(shadow)).toBe(statements.length);
});

import { Client } from "pg";
import { assertDisposableDatabase } from "./guard";

// The cap function reads "Payment", "Refund" and "Dispute" by bare name, so
// session temp tables stand in for them and the installed function is what runs.
let client: Client;

beforeAll(async () => {
  assertDisposableDatabase();
  client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query(`
    CREATE TEMP TABLE "Payment" ("id" text PRIMARY KEY, "amount" bigint);
    CREATE TEMP TABLE "Refund" ("paymentId" text, "amountPaise" bigint, "status" text);
    CREATE TEMP TABLE "Dispute" (
      "paymentId" text,
      "amountPaise" bigint,
      "deductedAmountPaise" bigint,
      "status" text
    );
  `);
});

afterAll(async () => {
  await client?.end();
});

beforeEach(async () => {
  await client.query(`TRUNCATE "Payment", "Refund", "Dispute"`);
});

type DisputeRow = {
  amountPaise: number;
  deductedAmountPaise: number | null;
  status: string;
};

async function seed(
  paidPaise: number,
  dispute: DisputeRow,
  refundPaise: number,
): Promise<void> {
  await client.query(`INSERT INTO "Payment" VALUES ('p', $1)`, [paidPaise]);
  await client.query(`INSERT INTO "Dispute" VALUES ('p', $1, $2, $3)`, [
    dispute.amountPaise,
    dispute.deductedAmountPaise,
    dispute.status,
  ]);
  await client.query(`INSERT INTO "Refund" VALUES ('p', $1, 'PENDING')`, [
    refundPaise,
  ]);
}

const cap = () =>
  client.query(`SELECT assert_payment_refunds_within_amount('p')`);

describe("payment_refunds_within_amount counts what the bank took on a dispute", () => {
  it.each<[string, number, DisputeRow, number]>([
    [
      "a part-lost dispute leaves the rest refundable",
      1_000_000,
      { amountPaise: 1_000_000, deductedAmountPaise: 400_000, status: "LOST" },
      600_000,
    ],
    [
      "a charge-refunded dispute counts its recorded deduction",
      1_000_000,
      {
        amountPaise: 1_000_000,
        deductedAmountPaise: 250_000,
        status: "CHARGE_REFUNDED",
      },
      750_000,
    ],
    [
      "a closed dispute recorded as nothing taken leaves the whole payment",
      800_000,
      { amountPaise: 800_000, deductedAmountPaise: 0, status: "CLOSED" },
      800_000,
    ],
    [
      "a won dispute pulls nothing",
      800_000,
      { amountPaise: 800_000, deductedAmountPaise: 0, status: "WON" },
      800_000,
    ],
    [
      "a dispute still under review pulls nothing",
      800_000,
      {
        amountPaise: 800_000,
        deductedAmountPaise: null,
        status: "UNDER_REVIEW",
      },
      800_000,
    ],
  ])("allows the refund when %s", async (_name, paid, dispute, refund) => {
    await seed(paid, dispute, refund);
    await expect(cap()).resolves.toBeDefined();
  });

  it.each<[string, number, DisputeRow, number]>([
    [
      "it exceeds what a part loss left",
      1_000_000,
      { amountPaise: 1_000_000, deductedAmountPaise: 400_000, status: "LOST" },
      600_001,
    ],
    [
      "a lost dispute has no recorded figure, so the whole amount counts",
      1_000_000,
      { amountPaise: 1_000_000, deductedAmountPaise: null, status: "LOST" },
      1,
    ],
    [
      "a closed dispute took the whole payment",
      800_000,
      { amountPaise: 800_000, deductedAmountPaise: 800_000, status: "CLOSED" },
      500_000,
    ],
    [
      "a closed dispute has no recorded figure, so the whole amount counts",
      800_000,
      { amountPaise: 800_000, deductedAmountPaise: null, status: "CLOSED" },
      1,
    ],
  ])("refuses the refund when %s", async (_name, paid, dispute, refund) => {
    await seed(paid, dispute, refund);
    await expect(cap()).rejects.toMatchObject({ code: "23514" });
  });
});

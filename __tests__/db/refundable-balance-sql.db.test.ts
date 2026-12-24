import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { Client } from "pg";
import { Prisma } from "@prisma/client";
import { assertDisposableDatabase } from "./guard";
import { refundableBalancePaise } from "../../lib/payments/refundable-balance";
import { refundableBalancePaiseSql } from "../../lib/payments/refundable-balance-sql";

let client: Client;

function physicalName(modelName: string, fieldName?: string): string {
  const model = Prisma.dmmf.datamodel.models.find(
    (item) => item.name === modelName,
  );
  if (!model) throw new Error(`Missing fixture model ${modelName}`);
  if (fieldName === undefined) return `"${model.dbName ?? model.name}"`;
  const field = model.fields.find((item) => item.name === fieldName);
  if (!field)
    throw new Error(`Missing fixture field ${modelName}.${fieldName}`);
  return `"${field.dbName ?? field.name}"`;
}

beforeAll(async () => {
  assertDisposableDatabase();
  client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const fixtures: Record<string, Record<string, string>> = {
    Payment: {
      id: "text PRIMARY KEY",
      amountPaise: "bigint",
    },
    Refund: {
      paymentId: "text",
      amountPaise: "bigint",
      status: "text",
    },
    Dispute: {
      paymentId: "text",
      amountPaise: "bigint",
      deductedAmountPaise: "bigint",
      status: "text",
    },
  };
  await client.query(
    Object.entries(fixtures)
      .map(
        ([model, columns]) =>
          `CREATE TEMP TABLE ${physicalName(model)} (${Object.entries(columns)
            .map(([field, ddl]) => `${physicalName(model, field)} ${ddl}`)
            .join(", ")})`,
      )
      .join(";"),
  );
});

afterAll(async () => {
  await client?.end();
});

beforeEach(async () => {
  await client.query(
    `TRUNCATE ${["Payment", "Refund", "Dispute"]
      .map((model) => physicalName(model))
      .join(", ")}`,
  );
});

async function payment(id: string, amount: number) {
  await client.query(
    `INSERT INTO ${physicalName("Payment")} (${physicalName("Payment", "id")}, ${physicalName("Payment", "amountPaise")}) VALUES ($1, $2)`,
    [id, amount],
  );
}

async function refund(id: string, amount: number, status: string) {
  await client.query(
    `INSERT INTO ${physicalName("Refund")} (${physicalName("Refund", "paymentId")}, ${physicalName("Refund", "amountPaise")}, ${physicalName("Refund", "status")}) VALUES ($1, $2, $3)`,
    [id, amount, status],
  );
}

async function dispute(
  id: string,
  amount: number,
  status: string,
  deducted: number | null = null,
) {
  const column = (field: string) => physicalName("Dispute", field);
  await client.query(
    `INSERT INTO ${physicalName("Dispute")} (${column("paymentId")}, ${column("amountPaise")}, ${column("status")}, ${column("deductedAmountPaise")}) VALUES ($1, $2, $3, $4)`,
    [id, amount, status, deducted],
  );
}

async function sqlBalance(): Promise<number> {
  const sql = Prisma.sql`SELECT ${refundableBalancePaiseSql(
    Prisma.sql`p.${Prisma.raw(physicalName("Payment", "id"))}`,
    Prisma.sql`p.${Prisma.raw(physicalName("Payment", "amountPaise"))}`,
  )} AS balance FROM ${Prisma.raw(physicalName("Payment"))} p WHERE p.${Prisma.raw(physicalName("Payment", "id"))} = 'a'`;
  const actual = await client.query<{ balance: string }>(sql.text, [
    ...sql.values,
  ]);
  return Number(actual.rows[0].balance);
}

it.each(["SUCCEEDED", "PENDING", "FAILED", "CANCELLED"])(
  "SQL balance agrees with centralized arithmetic for %s refunds and returned disputes",
  async (status) => {
    await payment("a", 10000);
    await refund("a", 2500, status);
    await dispute("a", 3000, "LOST");
    await dispute("a", 4000, "UNDER_REVIEW");

    expect(await sqlBalance()).toBe(
      refundableBalancePaise(10000, {
        refunds: [{ amountPaise: 2500, status }],
        disputes: [
          { amountPaise: 3000, status: "LOST" },
          { amountPaise: 4000, status: "UNDER_REVIEW" },
        ],
      }),
    );
  },
);

it.each([
  ["lost for less than was disputed", "LOST", 8000, 3000, 7000],
  ["lost with no recorded deduction", "LOST", 3000, null, 7000],
  ["closed with a deduction", "CLOSED", 10000, 4000, 6000],
  ["closed with nothing taken, recorded as 0", "CLOSED", 10000, 0, 10000],
  ["closed with no figure recorded", "CLOSED", 10000, null, 0],
  [
    "charge refunded with no figure recorded",
    "CHARGE_REFUNDED",
    6000,
    null,
    4000,
  ],
  ["won", "WON", 10000, null, 10000],
  ["won, recorded as 0", "WON", 10000, 0, 10000],
])(
  "SQL balance agrees with centralized arithmetic for a dispute %s",
  async (_label, status, amountPaise, deductedAmountPaise, left) => {
    await payment("a", 10000);
    await dispute("a", amountPaise, status, deductedAmountPaise);

    const balance = await sqlBalance();

    expect(balance).toBe(left);
    expect(balance).toBe(
      refundableBalancePaise(10000, {
        refunds: [],
        disputes: [{ amountPaise, status, deductedAmountPaise }],
      }),
    );
  },
);

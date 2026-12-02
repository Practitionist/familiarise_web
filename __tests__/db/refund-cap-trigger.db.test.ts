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

const rupees = (r: number): number => Math.round(r * 100);

type DisputeRow = {
  amountPaise: number;
  deductedAmountPaise: number | null;
  status: string;
};

type Case = {
  paidPaise: number;
  disputes: DisputeRow[];
  refundsPaise: number[];
};

async function seed({ paidPaise, disputes, refundsPaise }: Case) {
  await client.query(`INSERT INTO "Payment" VALUES ('p', $1)`, [paidPaise]);
  for (const d of disputes) {
    await client.query(`INSERT INTO "Dispute" VALUES ('p', $1, $2, $3)`, [
      d.amountPaise,
      d.deductedAmountPaise,
      d.status,
    ]);
  }
  for (const amount of refundsPaise) {
    await client.query(`INSERT INTO "Refund" VALUES ('p', $1, 'PENDING')`, [
      amount,
    ]);
  }
}

const cap = () =>
  client.query(`SELECT assert_payment_refunds_within_amount('p')`);

const closedNoFigure: DisputeRow = {
  amountPaise: rupees(8_000),
  deductedAmountPaise: null,
  status: "CLOSED",
};
const closedThreeThousand: DisputeRow = {
  amountPaise: rupees(8_000),
  deductedAmountPaise: rupees(3_000),
  status: "CLOSED",
};
const lostPart: DisputeRow = {
  amountPaise: rupees(10_000),
  deductedAmountPaise: rupees(4_000),
  status: "LOST",
};
const mixed: DisputeRow[] = [
  { amountPaise: rupees(4_000), deductedAmountPaise: null, status: "LOST" },
  { amountPaise: rupees(6_000), deductedAmountPaise: null, status: "CLOSED" },
];

describe("payment_refunds_within_amount counts what the bank took on a dispute", () => {
  it.each<[string, Case]>([
    [
      "a closure with no recorded figure, which the deployed runtime reads as won",
      {
        paidPaise: rupees(8_000),
        disputes: [closedNoFigure],
        refundsPaise: [rupees(500)],
      },
    ],
    [
      "a closure with ₹3,000 taken leaves ₹5,000",
      {
        paidPaise: rupees(8_000),
        disputes: [closedThreeThousand],
        refundsPaise: [rupees(5_000)],
      },
    ],
    [
      "a closure recorded as nothing taken leaves the whole ₹8,000",
      {
        paidPaise: rupees(8_000),
        disputes: [{ ...closedNoFigure, deductedAmountPaise: 0 }],
        refundsPaise: [rupees(8_000)],
      },
    ],
    [
      "a part loss of ₹4,000 on ₹10,000 leaves ₹6,000",
      {
        paidPaise: rupees(10_000),
        disputes: [lostPart],
        refundsPaise: [rupees(6_000)],
      },
    ],
    [
      "a charge-refunded dispute counts its recorded deduction",
      {
        paidPaise: rupees(10_000),
        disputes: [
          {
            amountPaise: rupees(10_000),
            deductedAmountPaise: rupees(2_500),
            status: "CHARGE_REFUNDED",
          },
        ],
        refundsPaise: [rupees(7_500)],
      },
    ],
    [
      "a lost ₹4,000 and a closed ₹6,000, neither with a figure, leave ₹6,000",
      {
        paidPaise: rupees(10_000),
        disputes: mixed,
        refundsPaise: [rupees(6_000)],
      },
    ],
    [
      "a won dispute pulls nothing",
      {
        paidPaise: rupees(8_000),
        disputes: [
          { ...closedNoFigure, deductedAmountPaise: 0, status: "WON" },
        ],
        refundsPaise: [rupees(8_000)],
      },
    ],
    [
      "a dispute still under review pulls nothing",
      {
        paidPaise: rupees(8_000),
        disputes: [{ ...closedNoFigure, status: "UNDER_REVIEW" }],
        refundsPaise: [rupees(8_000)],
      },
    ],
  ])("allows the refund when %s", async (_name, c) => {
    await seed(c);
    await expect(cap()).resolves.toBeDefined();
  });

  it.each<[string, Case]>([
    [
      "it exceeds the ₹5,000 a ₹3,000 closure left",
      {
        paidPaise: rupees(8_000),
        disputes: [closedThreeThousand],
        refundsPaise: [rupees(5_000.01)],
      },
    ],
    [
      "a lost ₹8,000 with no recorded figure counts in full",
      {
        paidPaise: rupees(8_000),
        disputes: [{ ...closedNoFigure, status: "LOST" }],
        refundsPaise: [rupees(0.01)],
      },
    ],
    [
      "it exceeds the ₹6,000 a part loss left",
      {
        paidPaise: rupees(10_000),
        disputes: [lostPart],
        refundsPaise: [rupees(6_000.01)],
      },
    ],
    [
      "it exceeds the ₹6,000 two mixed disputes left",
      {
        paidPaise: rupees(10_000),
        disputes: mixed,
        refundsPaise: [rupees(6_000.01)],
      },
    ],
    [
      "refunds beside a closure with no figure exceed the ₹8,000 paid",
      {
        paidPaise: rupees(8_000),
        disputes: [closedNoFigure],
        refundsPaise: [rupees(5_000), rupees(3_000.01)],
      },
    ],
  ])("refuses the refund when %s", async (_name, c) => {
    await seed(c);
    await expect(cap()).rejects.toMatchObject({ code: "23514" });
  });
});

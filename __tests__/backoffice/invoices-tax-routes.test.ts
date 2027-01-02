/**
 * @vitest-environment node
 */

/**
 * The Invoices & tax reads: an invoice list filters to one India month and
 * refuses a month that is not one, its CSV is the same filtered read, an
 * organisation invoice carries what it still owes from the settlement helper,
 * the Overdue line counts by the predicate the overdue filter lists, and the
 * TDS quarter view reads one quarter from the stored records, at most a fixed
 * number of grouped rows of it, and says so when the quarter holds more.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/feature-flags", () => ({ ENABLE_TDS_ADMIN_VIEW: true }));
const mockViewer = vi.hoisted(() => ({ id: "admin-1", role: "ADMIN" }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({ session: { user: mockViewer } }),
}));

// What an invoice still owes is the settlement helper's figure; the route only passes it on.
const mockOutstanding = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/billing/invoice-balance", () => ({
  readCreditedSettlements: async () => new Map(),
  readCreditUses: async () => () => ({
    taken: [
      {
        invoiceId: "inv-o0",
        invoiceNumber: "ACME-2026-000",
        amountPaise: 100_000,
      },
    ],
    given: [],
    sent: [],
  }),
  outstandingPaiseByInvoice: (...args: unknown[]) => mockOutstanding(...args),
}));

const mockCalls: Record<string, unknown[]> = {};
const mockRows: Record<string, unknown[]> = {};
const mockCounts: Record<string, number> = {};
/** Records each call under `<model>.<method>` and answers with the rows set for it. */
function mockModel(model: string) {
  const record = (method: string, args: unknown) => {
    const key = `${model}.${method}`;
    mockCalls[key] = [...(mockCalls[key] ?? []), args];
    return key;
  };
  return {
    findMany: async (args: unknown) => mockRows[record("findMany", args)] ?? [],
    groupBy: async (args: unknown) => mockRows[record("groupBy", args)] ?? [],
    count: async (args: unknown) => mockCounts[record("count", args)] ?? 0,
  };
}
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consumerInvoice: mockModel("consumerInvoice"),
    organizationInvoice: mockModel("organizationInvoice"),
    tDSRecord: mockModel("tDSRecord"),
    expertProfile: mockModel("expertProfile"),
    organization: mockModel("organization"),
    // A CSV export writes its audit row here before it answers the file.
    opsActionLog: { create: async () => ({ id: "export-audit" }) },
  },
}));

import { GET as invoicesGet } from "../../app/api/admin/invoices/route";
import { GET as tdsGet } from "../../app/api/admin/tds/route";
import {
  CSV_EXPORT_ROW_CAP,
  CSV_EXPORT_TRUNCATED_HEADER,
} from "../../lib/backoffice/csv-export";
import {
  consumerInvoiceListPageSchema,
  orgInvoiceListPageSchema,
} from "../../lib/backoffice/invoice-list-schemas";
import { OVERDUE_ORG_INVOICE_WHERE } from "../../lib/backoffice/queue-predicates";
import { TDS_QUARTER_GROUP_CAP } from "../../lib/backoffice/tds-quarter";
import {
  tdsDueQuartersSchema,
  tdsQuarterPageSchema,
} from "../../lib/backoffice/tds-schemas";

const get = (route: (r: NextRequest) => Promise<Response>, path: string) =>
  route(new NextRequest(`http://test${path}`));

type Call = {
  where: unknown;
  take?: number;
  skip?: number;
  select?: unknown;
  orderBy?: unknown;
};
const calls = (key: string) => (mockCalls[key] ?? []) as Call[];

/** October 2026 in India: from 00:00 IST on the 1st to 00:00 IST on 1 November. */
const OCTOBER = {
  gte: new Date("2026-09-30T18:30:00.000Z"),
  lt: new Date("2026-10-31T18:30:00.000Z"),
};

const consumerInvoice = {
  id: "inv-c1",
  paymentId: "pay-1",
  userId: "user-1",
  invoiceNumber: "FAM/26-27/000041",
  buyerName: "Asha Rao",
  buyerEmail: "asha@example.test",
  taxableValuePaise: 100_000,
  cgstPaise: 9_000,
  sgstPaise: 9_000,
  igstPaise: 0,
  totalPaise: 118_000,
  currency: "INR",
  issuedAt: new Date("2026-10-05T06:30:00.000Z"),
  creditNotes: [
    { creditNoteNumber: "CN/26-27/000007", isCommercial: false },
    { creditNoteNumber: "CN/26-27/000009", isCommercial: true },
  ],
  payment: { appointment: null },
};

const orgInvoice = (overrides: Record<string, unknown> = {}) => ({
  id: "inv-o1",
  invoiceNumber: "ACME-2026-001",
  status: "ISSUED",
  issuedAt: new Date("2026-10-02T06:30:00.000Z"),
  createdAt: new Date("2026-10-01T06:30:00.000Z"),
  dueDate: new Date("2026-11-01T06:30:00.000Z"),
  paidAt: null,
  buyerGstin: "29ABCDE1234F1Z5",
  subtotalPaise: 500_000,
  cgstPaise: 0,
  sgstPaise: 0,
  igstPaise: 90_000,
  totalPaise: 590_000,
  displayCurrency: "INR",
  pdfUrl: null,
  organization: { id: "org-1", name: "Acme Learning" },
  ...overrides,
});

beforeEach(() => {
  for (const store of [mockCalls, mockRows, mockCounts]) {
    for (const key of Object.keys(store)) delete store[key];
  }
  mockViewer.role = "ADMIN";
  mockOutstanding.mockReset().mockResolvedValue(new Map());
});

describe("invoice month filter", () => {
  it("lists learner invoices issued in the India month", async () => {
    mockRows["consumerInvoice.findMany"] = [consumerInvoice];
    mockCounts["consumerInvoice.count"] = 1;
    const res = await get(
      invoicesGet,
      "/api/admin/invoices?scope=b2c&month=2026-10",
    );
    expect(res.status).toBe(200);
    const where = { AND: [{ issuedAt: OCTOBER }] };
    expect(calls("consumerInvoice.findMany")[0].where).toEqual(where);
    // The total counts the same set the page lists.
    expect(calls("consumerInvoice.count")[0].where).toEqual(where);
    const body = consumerInvoiceListPageSchema.parse(await res.json());
    expect(body.total).toBe(1);
  });

  it("puts an organisation invoice in its issue month, and a draft in the month it was created", async () => {
    await get(invoicesGet, "/api/admin/invoices?scope=b2b&month=2026-10");
    expect(calls("organizationInvoice.findMany")[0].where).toEqual({
      AND: [
        {
          OR: [{ issuedAt: OCTOBER }, { issuedAt: null, createdAt: OCTOBER }],
        },
      ],
    });
  });

  it("adds no date filter without a month", async () => {
    await get(invoicesGet, "/api/admin/invoices?scope=b2c");
    await get(invoicesGet, "/api/admin/invoices?scope=b2b");
    expect(calls("consumerInvoice.findMany")[0].where).toEqual({});
    expect(calls("organizationInvoice.findMany")[0].where).toEqual({});
  });

  it.each([
    ["a thirteenth month", "2026-13"],
    ["month zero", "2026-00"],
    ["a one-digit month", "2026-1"],
    ["a day", "2026-10-05"],
    ["a word", "october"],
  ])(
    "answers 400 for %s, on both lists, and reads nothing",
    async (_n, month) => {
      for (const scope of ["b2c", "b2b"]) {
        const res = await get(
          invoicesGet,
          `/api/admin/invoices?scope=${scope}&month=${month}`,
        );
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: "INVALID_QUERY" });
      }
      expect(Object.keys(mockCalls)).toEqual([]);
    },
  );

  it("answers 400 for a scope that is neither list", async () => {
    const res = await get(invoicesGet, "/api/admin/invoices?scope=b2x");
    expect(res.status).toBe(400);
  });
});

describe("invoice rows", () => {
  it("sends a learner invoice's stored amounts, its credit notes oldest first, and its document link", async () => {
    mockRows["consumerInvoice.findMany"] = [consumerInvoice];
    const body = consumerInvoiceListPageSchema.parse(
      await (await get(invoicesGet, "/api/admin/invoices?scope=b2c")).json(),
    );
    expect(body.invoices[0]).toEqual({
      id: "inv-c1",
      paymentId: "pay-1",
      invoiceNumber: "FAM/26-27/000041",
      issuedAt: "2026-10-05T06:30:00.000Z",
      buyer: { id: "user-1", name: "Asha Rao", email: "asha@example.test" },
      taxableValuePaise: 100_000,
      cgstPaise: 9_000,
      sgstPaise: 9_000,
      igstPaise: 0,
      totalPaise: 118_000,
      currency: "INR",
      status: "CREDIT_NOTED",
      creditNotes: [
        { number: "CN/26-27/000007", commercial: false },
        { number: "CN/26-27/000009", commercial: true },
      ],
      booking: null,
      pdfUrl: "/api/payments/pay-1/invoice/pdf",
    });
    // The credit notes are read in a stated order, not the database's.
    expect(calls("consumerInvoice.findMany")[0].select).toMatchObject({
      creditNotes: { orderBy: [{ issuedAt: "asc" }, { id: "asc" }] },
    });
  });

  it("keeps the buyer's email from a viewer who is not an admin", async () => {
    mockViewer.role = "STAFF";
    mockRows["consumerInvoice.findMany"] = [consumerInvoice];
    const body = consumerInvoiceListPageSchema.parse(
      await (await get(invoicesGet, "/api/admin/invoices?scope=b2c")).json(),
    );
    expect(body.invoices[0].buyer).toEqual({
      id: "user-1",
      name: "Asha Rao",
      email: null,
    });
  });

  it("links an organisation invoice to its stored document, else the document route, and a draft to nothing", async () => {
    mockRows["organizationInvoice.findMany"] = [
      orgInvoice({ id: "a", pdfUrl: "https://files.example.test/a.pdf" }),
      orgInvoice({ id: "b", pdfUrl: "http://files.example.test/b.pdf" }),
      orgInvoice({ id: "c", status: "DRAFT", issuedAt: null }),
    ];
    const body = orgInvoiceListPageSchema.parse(
      await (await get(invoicesGet, "/api/admin/invoices?scope=b2b")).json(),
    );
    expect(body.invoices.map((inv) => inv.pdfUrl)).toEqual([
      "https://files.example.test/a.pdf",
      "/api/organizations/org-1/billing-account/invoices/b/pdf",
      null,
    ]);
    expect(body.invoices[0]).toMatchObject({
      gstin: "29ABCDE1234F1Z5",
      taxableValuePaise: 500_000,
      igstPaise: 90_000,
      totalPaise: 590_000,
      organization: { id: "org-1", name: "Acme Learning" },
    });
  });

  it("sends what each organisation invoice still owes, from one helper call for the page", async () => {
    const rows = [
      orgInvoice({ id: "a" }),
      orgInvoice({ id: "b", status: "PAID" }),
      orgInvoice({ id: "c" }),
    ];
    mockRows["organizationInvoice.findMany"] = rows;
    mockOutstanding.mockResolvedValue(
      new Map([
        ["a", 240_000],
        ["b", 0],
      ]),
    );
    const body = orgInvoiceListPageSchema.parse(
      await (await get(invoicesGet, "/api/admin/invoices?scope=b2b")).json(),
    );
    // The helper's figure as it is; an invoice it does not name owes nothing.
    expect(body.invoices.map((inv) => inv.outstandingPaise)).toEqual([
      240_000, 0, 0,
    ]);
    expect(body.invoices[0].creditTaken).toEqual([
      {
        invoiceId: "inv-o0",
        invoiceNumber: "ACME-2026-000",
        amountPaise: 100_000,
      },
    ]);
    expect(mockOutstanding).toHaveBeenCalledTimes(1);
    expect(mockOutstanding.mock.calls[0][1]).toEqual(rows);
  });

  it("asks nothing about what is owed for a learner invoice", async () => {
    mockRows["consumerInvoice.findMany"] = [consumerInvoice];
    const res = await get(invoicesGet, "/api/admin/invoices?scope=b2c");
    const body = (await res.json()) as { invoices: Record<string, unknown>[] };
    expect(body.invoices[0]).not.toHaveProperty("outstandingPaise");
    expect(mockOutstanding).not.toHaveBeenCalled();
  });
});

describe("overdue organisation invoices", () => {
  it("counts by the one predicate, whatever the list is filtered to", async () => {
    mockCounts["organizationInvoice.count"] = 3;
    const res = await get(
      invoicesGet,
      "/api/admin/invoices?scope=b2b&month=2026-10&q=acme&status=PAID",
    );
    const body = orgInvoiceListPageSchema.parse(await res.json());
    expect(body.overdueCount).toBe(3);
    const counted = calls("organizationInvoice.count").map((c) => c.where);
    // One count for the filtered list's total, one for the Overdue line.
    expect(counted).toHaveLength(2);
    expect(counted[1]).toBe(OVERDUE_ORG_INVOICE_WHERE);
  });

  it("lists exactly the counted set when the list is filtered to overdue", async () => {
    await get(invoicesGet, "/api/admin/invoices?scope=b2b&status=OVERDUE");
    const listed = calls("organizationInvoice.findMany")[0].where as {
      AND: unknown[];
    };
    expect(listed.AND).toHaveLength(1);
    expect(listed.AND[0]).toBe(OVERDUE_ORG_INVOICE_WHERE);
    const [total, overdue] = calls("organizationInvoice.count");
    expect(total.where).toEqual({ AND: [overdue.where] });
  });
});

describe("invoice CSV", () => {
  const FILTERS = "scope=b2b&status=PAID&month=2026-10&q=acme";

  it("exports the rows the same filters list, without paging", async () => {
    mockRows["organizationInvoice.findMany"] = [
      orgInvoice({ status: "PAID", paidAt: new Date("2026-10-20T06:30:00Z") }),
    ];
    mockOutstanding.mockResolvedValue(new Map([["inv-o1", 125_050]]));
    await get(invoicesGet, `/api/admin/invoices?${FILTERS}&page=2`);
    const res = await get(
      invoicesGet,
      `/api/admin/invoices?${FILTERS}&format=csv&page=2`,
    );
    const [listed, exported] = calls("organizationInvoice.findMany");
    expect(exported.where).toEqual(listed.where);
    expect(listed).toMatchObject({ skip: 20, take: 20 });
    expect(exported.skip).toBeUndefined();
    expect(exported.take).toBe(CSV_EXPORT_ROW_CAP + 1);

    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="invoices-b2b-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBeNull();
    const [header, row] = (await res.text())
      .replace("\uFEFF", "")
      .split("\r\n");
    expect(header).toBe(
      "Invoice number,Issued (IST),Organisation,GSTIN,Taxable value,CGST,SGST,IGST,Total,Credit from earlier invoices,Outstanding,Currency,Status,Due (IST),Paid (IST)",
    );
    expect(row).toBe(
      "ACME-2026-001,2026-10-02 12:00,Acme Learning,29ABCDE1234F1Z5,5000.00,0.00,0.00,900.00,5900.00,1000.00,1250.50,INR,Paid,2026-11-01 12:00,2026-10-20 12:00",
    );
  });

  it("reads what is owed once for a whole export, however many rows it holds", async () => {
    const rows = Array.from({ length: CSV_EXPORT_ROW_CAP + 1 }, (_, at) =>
      orgInvoice({ id: `inv-${at}` }),
    );
    mockRows["organizationInvoice.findMany"] = rows;
    mockOutstanding.mockResolvedValue(new Map([["inv-0", 590_000]]));
    const res = await get(
      invoicesGet,
      "/api/admin/invoices?scope=b2b&format=csv",
    );
    expect(mockOutstanding).toHaveBeenCalledTimes(1);
    expect(mockOutstanding.mock.calls[0][1]).toHaveLength(rows.length);
    const lines = (await res.text()).replace("\uFEFF", "").trim().split("\r\n");
    // The header and the capped rows; the first owes its total, the rest nothing.
    expect(lines).toHaveLength(CSV_EXPORT_ROW_CAP + 1);
    const owedIn = (line: string) => [line.split(",")[8], line.split(",")[10]];
    expect(owedIn(lines[1])).toEqual(["5900.00", "5900.00"]);
    expect(owedIn(lines[2])).toEqual(["5900.00", "0.00"]);
  });

  it("exports learner invoices with the table's columns", async () => {
    mockRows["consumerInvoice.findMany"] = [consumerInvoice];
    const res = await get(
      invoicesGet,
      "/api/admin/invoices?scope=b2c&status=CREDIT_NOTED&month=2026-10&format=csv",
    );
    expect(calls("consumerInvoice.findMany")[0].where).toEqual({
      AND: [{ creditNotes: { some: {} } }, { issuedAt: OCTOBER }],
    });
    expect(calls("consumerInvoice.count")).toEqual([]);
    const [header, row] = (await res.text())
      .replace("\uFEFF", "")
      .split("\r\n");
    expect(header).toBe(
      "Invoice number,Issued (IST),Buyer name,Buyer email,Taxable value,CGST,SGST,IGST,Total,Currency,Status,Credit notes",
    );
    expect(row).toBe(
      "FAM/26-27/000041,2026-10-05 12:00,Asha Rao,asha@example.test,1000.00,90.00,90.00,0.00,1180.00,INR,Credit note issued,CN/26-27/000007; CN/26-27/000009",
    );
    // The file is the list as a spreadsheet; it names no filing layout.
    expect(header).not.toMatch(/GSTR/i);
  });

  it("says so when the export stopped at the row cap", async () => {
    mockRows["consumerInvoice.findMany"] = Array.from(
      { length: CSV_EXPORT_ROW_CAP + 1 },
      () => consumerInvoice,
    );
    const res = await get(
      invoicesGet,
      "/api/admin/invoices?scope=b2c&format=csv",
    );
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBe("1");
    expect((await res.text()).trim().split("\r\n")).toHaveLength(
      CSV_EXPORT_ROW_CAP + 1,
    );
  });
});

/** One quarter's grouped records: two experts and an organisation. */
const QUARTER_GROUPS = [
  {
    expertProfileId: "cp-a",
    organizationId: null,
    tdsSection: "194O",
    challanNumber: "0510308/00042",
    certificateNumber: null,
    isReportedInForm26Q: true,
    _sum: { tdsAmountPaise: BigInt(40_000) },
    _count: 2,
  },
  {
    expertProfileId: "cp-a",
    organizationId: null,
    tdsSection: "194O",
    challanNumber: null,
    certificateNumber: null,
    isReportedInForm26Q: false,
    _sum: { tdsAmountPaise: BigInt(-5_000) },
    _count: 1,
  },
  {
    expertProfileId: "cp-b",
    organizationId: null,
    tdsSection: "194O",
    challanNumber: null,
    certificateNumber: null,
    isReportedInForm26Q: false,
    _sum: { tdsAmountPaise: BigInt(60_000) },
    _count: 3,
  },
  {
    expertProfileId: null,
    organizationId: "org-1",
    tdsSection: "194J",
    challanNumber: null,
    certificateNumber: "CERT-9",
    isReportedInForm26Q: true,
    _sum: { tdsAmountPaise: BigInt(10_000) },
    _count: 1,
  },
];

/** A record of a completed payout of `paise`, as the credit reading selects it. */
const credited = (
  quarter: number,
  deductee: { expertProfileId: string } | { organizationId: string },
  paise: number,
) => {
  const payout = { id: `po-${paise}`, status: "COMPLETED" };
  const expert = "expertProfileId" in deductee;
  return {
    expertProfileId: null,
    organizationId: null,
    ...deductee,
    quarter,
    tdsSection: "194O",
    tdsRateBps: 10,
    cumulativeAmountCreditedPaise: paise,
    tdsAmountPaise: paise / 1_000,
    isReversal: false,
    isReportedInForm26Q: false,
    payout: expert ? { ...payout, amountPaise: paise } : null,
    orgPayout: expert ? null : { ...payout, netPayoutPaise: paise },
  };
};

function serveQuarter() {
  mockRows["tDSRecord.groupBy"] = QUARTER_GROUPS;
  mockRows["tDSRecord.findMany"] = [
    credited(1, { expertProfileId: "cp-a" }, 5_000_000),
    credited(2, { expertProfileId: "cp-a" }, 4_000_000),
    credited(2, { expertProfileId: "cp-b" }, 6_000_000),
    credited(2, { organizationId: "org-1" }, 1_000_000),
  ];
  mockRows["expertProfile.findMany"] = [
    {
      id: "cp-a",
      userId: "user-a",
      user: { name: "Asha Rao", email: "asha@example.test" },
      taxInfo: { panLast4: "234F", isPanVerified: true },
    },
    {
      id: "cp-b",
      userId: "user-b",
      user: { name: "Bela Shah", email: "bela@example.test" },
      taxInfo: null,
    },
  ];
  mockRows["organization.findMany"] = [
    {
      id: "org-1",
      name: "Acme",
      taxInfo: { legalName: "Acme Learning Pvt Ltd", panLast4: "999Z" },
    },
  ];
}

describe("TDS quarter view", () => {
  const QUARTER = "/api/admin/tds?view=quarter&fy=2026-27";

  it("reads the one quarter asked for, and the year's records up to it for what was credited", async () => {
    serveQuarter();
    const res = await get(tdsGet, `${QUARTER}&quarter=2`);
    expect(res.status).toBe(200);
    const [quarter] = calls("tDSRecord.groupBy");
    const [records] = calls("tDSRecord.findMany");
    expect(quarter.where).toEqual({ financialYear: "2026-27", quarter: 2 });
    // Records are read for this quarter's deductees only.
    expect(records.where).toEqual({
      financialYear: "2026-27",
      quarter: { lte: 2 },
      OR: [
        { expertProfileId: { in: ["cp-a", "cp-b"] } },
        { organizationId: { in: ["org-1"] } },
      ],
    });
    const body = tdsQuarterPageSchema.parse(await res.json());
    expect(body).toMatchObject({
      financialYear: "2026-27",
      quarter: 2,
      total: 3,
      page: 1,
      pageSize: 20,
      cappedDeductees: null,
    });
    // Largest withholding first.
    expect(body.rows.map((row) => row.id)).toEqual([
      "expert:cp-b",
      "expert:cp-a",
      "org:org-1",
    ]);
    expect(body.rows[1]).toEqual({
      id: "expert:cp-a",
      kind: "EXPERT",
      name: "Asha Rao",
      email: "asha@example.test",
      userId: "user-a",
      organizationId: null,
      panLast4: "234F",
      isPanVerified: true,
      sections: ["194O"],
      // The quarter's completed payouts; the 50,000.00 of the quarter before is not in it.
      creditedPaise: 4_000_000,
      // A reversal nets against the quarter's withholding.
      tdsPaise: 35_000,
      challans: ["0510308/00042"],
      certificates: [],
      recordCount: 3,
      unfiledCount: 1,
    });
    expect(body.rows[2]).toMatchObject({
      kind: "ORGANIZATION",
      name: "Acme Learning Pvt Ltd",
      organizationId: "org-1",
      userId: null,
      panLast4: "999Z",
      isPanVerified: null,
      sections: ["194J"],
      certificates: ["CERT-9"],
      unfiledCount: 0,
    });
  });

  it("reads no record for a quarter with no deductee", async () => {
    await get(tdsGet, `${QUARTER}&quarter=3`);
    expect(calls("tDSRecord.groupBy")[0].where).toEqual({
      financialYear: "2026-27",
      quarter: 3,
    });
    expect(calls("tDSRecord.findMany")).toEqual([]);
  });

  it("takes at most the cap of grouped rows and one more, a deductee's groups together", async () => {
    serveQuarter();
    await get(tdsGet, `${QUARTER}&quarter=2`);
    const [quarter] = calls("tDSRecord.groupBy");
    expect(quarter.take).toBe(TDS_QUARTER_GROUP_CAP + 1);
    expect(TDS_QUARTER_GROUP_CAP).toBe(CSV_EXPORT_ROW_CAP);
    expect(quarter.orderBy).toEqual([
      { expertProfileId: "asc" },
      { organizationId: "asc" },
      { tdsSection: "asc" },
      { challanNumber: "asc" },
      { certificateNumber: "asc" },
      { isReportedInForm26Q: "asc" },
    ]);
  });

  it.each(["", "&quarter=0", "&quarter=5", "&quarter=2.5", "&quarter=second"])(
    "answers 400 for the quarter %j and reads nothing",
    async (quarter) => {
      const res = await get(tdsGet, `${QUARTER}${quarter}`);
      expect(res.status).toBe(400);
      expect(Object.keys(mockCalls)).toEqual([]);
    },
  );

  it("pages after the search, which matches a name or the last four of a PAN", async () => {
    serveQuarter();
    const byName = tdsQuarterPageSchema.parse(
      await (await get(tdsGet, `${QUARTER}&quarter=2&q=bela`)).json(),
    );
    expect(byName.rows.map((row) => row.id)).toEqual(["expert:cp-b"]);
    expect(byName.total).toBe(1);

    serveQuarter();
    const byPan = tdsQuarterPageSchema.parse(
      await (await get(tdsGet, `${QUARTER}&quarter=2&q=999z`)).json(),
    );
    expect(byPan.rows.map((row) => row.id)).toEqual(["org:org-1"]);

    serveQuarter();
    const second = tdsQuarterPageSchema.parse(
      await (
        await get(tdsGet, `${QUARTER}&quarter=2&page=2&pageSize=2`)
      ).json(),
    );
    expect(second.rows.map((row) => row.id)).toEqual(["org:org-1"]);
    expect(second).toMatchObject({ total: 3, page: 2, pageSize: 2 });
  });

  it("exports the quarter's rows with the table's columns", async () => {
    serveQuarter();
    const res = await get(tdsGet, `${QUARTER}&quarter=2&q=a&format=csv`);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="tds-2026-27-q2-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    const lines = (await res.text()).replace("\uFEFF", "").trim().split("\r\n");
    expect(lines).toEqual([
      "Deductee,Type,Email,PAN,PAN verified,Section,Credited after refunds,TDS withheld,Challan,Certificate,Filing",
      "Bela Shah,Expert,bela@example.test,,No,194O,60000.00,600.00,,,Not filed",
      "Asha Rao,Expert,asha@example.test,XXXXXX234F,Yes,194O,40000.00,350.00,0510308/00042,,Not filed",
      "Acme Learning Pvt Ltd,Organisation,,XXXXXX999Z,,194J,10000.00,100.00,,CERT-9,Filed",
    ]);
  });
});

describe("a TDS quarter with more grouped rows than one read takes", () => {
  const QUARTER = "/api/admin/tds?view=quarter&fy=2026-27&quarter=2";
  const group = (expertProfileId: string, filed: boolean) => ({
    expertProfileId,
    organizationId: null,
    tdsSection: "194O",
    challanNumber: null,
    certificateNumber: null,
    isReportedInForm26Q: filed,
    _sum: { tdsAmountPaise: BigInt(1_000) },
    _count: 1,
  });
  const deductee = (i: number) => `cp-${String(i).padStart(5, "0")}`;
  /** One group past the cap, in the read's order; the last deductee's two groups straddle the cap. */
  const OVER_CAP = [
    ...Array.from({ length: TDS_QUARTER_GROUP_CAP - 1 }, (_, i) =>
      group(deductee(i), false),
    ),
    group("cp-last", false),
    group("cp-last", true),
  ];
  const WHOLE_DEDUCTEES = TDS_QUARTER_GROUP_CAP - 1;

  it("lists only deductees whose every group was read, and says how many", async () => {
    mockRows["tDSRecord.groupBy"] = OVER_CAP;
    const body = tdsQuarterPageSchema.parse(
      await (await get(tdsGet, `${QUARTER}&pageSize=2`)).json(),
    );
    expect(body.cappedDeductees).toBe(WHOLE_DEDUCTEES);
    expect(body.total).toBe(WHOLE_DEDUCTEES);
    // Each figure shown is a whole one: one record, 10.00 withheld.
    expect(body.rows).toHaveLength(2);
    for (const row of body.rows) {
      expect(row).toMatchObject({ tdsPaise: 1_000, recordCount: 1 });
    }
    // Records are read for the kept deductees, not the one left out.
    const records = calls("tDSRecord.findMany")[0].where as {
      OR: [{ expertProfileId: { in: string[] } }, unknown];
    };
    expect(records.OR[0].expertProfileId.in).toHaveLength(WHOLE_DEDUCTEES);
    expect(records.OR[0].expertProfileId.in).not.toContain("cp-last");
  });

  it("still says so when a search narrows what is listed", async () => {
    mockRows["tDSRecord.groupBy"] = OVER_CAP;
    const body = tdsQuarterPageSchema.parse(
      await (await get(tdsGet, `${QUARTER}&q=nobody`)).json(),
    );
    expect(body.total).toBe(0);
    expect(body.cappedDeductees).toBe(WHOLE_DEDUCTEES);
  });

  it("marks the export as incomplete", async () => {
    mockRows["tDSRecord.groupBy"] = OVER_CAP;
    const res = await get(tdsGet, `${QUARTER}&format=csv`);
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBe("1");
    // A header line and one line for each whole deductee.
    expect((await res.text()).trim().split("\r\n")).toHaveLength(
      WHOLE_DEDUCTEES + 1,
    );
  });

  it("does not mark the export of a quarter the read held whole", async () => {
    mockRows["tDSRecord.groupBy"] = OVER_CAP.slice(0, TDS_QUARTER_GROUP_CAP);
    const res = await get(tdsGet, `${QUARTER}&format=csv`);
    expect(res.headers.get(CSV_EXPORT_TRUNCATED_HEADER)).toBeNull();
    // The last deductee's one group inside the cap is its whole quarter here.
    expect((await res.text()).trim().split("\r\n")).toHaveLength(
      TDS_QUARTER_GROUP_CAP + 1,
    );
  });
});

describe("TDS quarters waiting to be filed", () => {
  afterEach(() => vi.useRealTimers());

  it("lists closed quarters with an unfiled record, oldest first, and leaves the open quarter out", async () => {
    // 15 November 2026 in India: FY 2026-27 Q3 is open.
    vi.useFakeTimers({ toNotFake: ["nextTick", "setImmediate"] }).setSystemTime(
      new Date("2026-11-15T06:00:00.000Z"),
    );
    mockRows["tDSRecord.groupBy"] = [
      {
        financialYear: "2026-27",
        quarter: 3,
        _sum: { tdsAmountPaise: BigInt(70_000) },
        _count: 4,
      },
      {
        financialYear: "2026-27",
        quarter: 2,
        _sum: { tdsAmountPaise: BigInt(50_000) },
        _count: 3,
      },
      {
        financialYear: "2025-26",
        quarter: 4,
        _sum: { tdsAmountPaise: BigInt(-2_000) },
        _count: 1,
      },
    ];
    const res = await get(tdsGet, "/api/admin/tds?view=due");
    expect(calls("tDSRecord.groupBy")[0].where).toEqual({
      isReportedInForm26Q: false,
    });
    expect(tdsDueQuartersSchema.parse(await res.json())).toEqual({
      quarters: [
        {
          financialYear: "2025-26",
          quarter: 4,
          tdsPaise: -2_000,
          recordCount: 1,
        },
        {
          financialYear: "2026-27",
          quarter: 2,
          tdsPaise: 50_000,
          recordCount: 3,
        },
      ],
    });
  });
});

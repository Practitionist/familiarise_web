/**
 * Recording a TDS filing marks the records the quarter's return export read, and
 * no others: a record written after the export stays due for a later return.
 */
import { NextRequest } from "next/server";

import { seedHost } from "../booking/harness";
import { seedUser } from "../seed";

const mockStored = new Map<string, Buffer>();
jest.mock("../../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: async (o: {
    storagePath: string;
    body: Buffer;
  }) => {
    mockStored.set(o.storagePath, o.body);
  },
  privateFinanceObjectExists: async (path: string) => mockStored.has(path),
  readPrivateFinanceObject: async (path: string) =>
    mockStored.get(path) ?? null,
}));
const mockOperator = { id: "", role: "ADMIN" };
jest.mock("../../../lib/auth-helpers", () => ({
  ...jest.requireActual("../../../lib/auth-helpers"),
  requireBackofficeSurface: async () => ({ session: { user: mockOperator } }),
}));
jest.mock("../../../lib/feature-flags", () => ({
  ...jest.requireActual("../../../lib/feature-flags"),
  ENABLE_TDS_ADMIN_VIEW: true,
}));

import { GET, POST } from "../../../app/api/admin/tds/route";
import { runTdsReturnDraftExport } from "../../../jobs/compliance/tds-26q-draft-export";
import prisma from "../../../lib/prisma";

const FILED_ON = "2026-12-01";

beforeAll(async () => {
  mockOperator.id = (await seedUser()).userId;
});
beforeEach(() => mockStored.clear());

/** A quarter no other suite writes to. */
const PERIOD = { financialYear: "2043-44", quarter: 2 };

async function seedRecord(tdsAmountPaise: number) {
  const host = await seedHost();
  const { id } = await prisma.tDSRecord.create({
    data: {
      ...PERIOD,
      expertProfileId: host.expertProfileId,
      cumulativeAmountCreditedPaise: tdsAmountPaise * 1_000,
      tdsAmountPaise,
      tdsRateBps: 10,
      tdsSection: "194O",
    },
    select: { id: true },
  });
  return id;
}

const isFiled = async (id: string) =>
  (await prisma.tDSRecord.findUniqueOrThrow({ where: { id } }))
    .isReportedInForm26Q;

/** The export the filing dialog names, as the tab reads it. */
async function currentExport() {
  const res = await GET(
    new NextRequest(
      `http://test/api/admin/tds?view=export&fy=${PERIOD.financialYear}&quarter=${PERIOD.quarter}`,
    ),
  );
  return (await res.json()).export as
    { exportedAt: string; recordCount: number } | null | undefined;
}

const recordFiling = (exportedAt: string | undefined) =>
  POST(
    new NextRequest("http://test/api/admin/tds", {
      method: "POST",
      body: JSON.stringify({
        ...PERIOD,
        filingDate: FILED_ON,
        ackNumber: "ACK1",
        isReportedInForm26Q: true,
        exportedAt,
        reason: "filed the quarterly return",
      }),
    }),
    { params: Promise.resolve({}) },
  );

it("marks the export's records filed and leaves a later record for the next return", async () => {
  const exported = await seedRecord(50_000);
  await runTdsReturnDraftExport(PERIOD);
  const late = await seedRecord(20_000);

  const shown = await currentExport();
  const res = await recordFiling(shown?.exportedAt);

  expect(res.status).toBe(200);
  expect(await isFiled(exported)).toBe(true);
  expect(await isFiled(late)).toBe(false);

  // The later record files with an export of its own.
  await runTdsReturnDraftExport(PERIOD);
  const amended = await currentExport();
  expect(amended?.recordCount).toBe(1);
  expect((await recordFiling(amended?.exportedAt)).status).toBe(200);
  expect(await isFiled(late)).toBe(true);
}, 60_000);

it("marks nothing when no export exists, or when another export replaced the one named", async () => {
  const id = await seedRecord(30_000);

  const missing = await recordFiling(new Date().toISOString());
  expect(missing.status).toBe(409);
  expect((await missing.json()).code).toBe("EXPORT_MISSING");

  await runTdsReturnDraftExport(PERIOD);
  const first = await currentExport();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await runTdsReturnDraftExport(PERIOD);

  const replaced = await recordFiling(first?.exportedAt);
  expect(replaced.status).toBe(409);
  expect((await replaced.json()).code).toBe("EXPORT_REPLACED");
  expect((await recordFiling(undefined)).status).toBe(400);
  expect(await isFiled(id)).toBe(false);
}, 60_000);

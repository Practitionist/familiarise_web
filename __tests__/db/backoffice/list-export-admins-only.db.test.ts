/**
 * A file of a back-office list is an admin's to take. The routes are found by reading every
 * back-office route file, so a new CSV or bulk-file route is checked without being listed here. The
 * surface gate always passes below: only `lists.export` can refuse. On real Postgres, every read a
 * route makes is a statement the client sends, so a refusal that reads nothing sends none.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import prisma from "@/lib/prisma";

import { seedUser } from "../seed";

const mockViewer: { id: string; role: "ADMIN" | "STAFF" } = vi.hoisted(() => ({
  id: "",
  role: "STAFF",
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { ...mockViewer } },
  }),
}));

const mockSignedUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage/private-finance-object", () => ({
  privateFinanceObjectExists: async () => true,
  createPrivateFinanceSignedUrl: async () => {
    mockSignedUrl();
    return "https://storage.test/file.csv";
  },
}));
vi.mock("@/lib/backoffice/tds-quarter", async (original) => ({
  ...(await original<typeof import("@/lib/backoffice/tds-quarter")>()),
  readTdsReturnCoverage: async () => ({ csvPath: "tds.csv", recordIds: [] }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  moneyOpsLimiter: undefined,
  gstRegisterDownloadLimiter: undefined,
  participantReadLimiter: undefined,
}));
vi.mock("@/lib/feature-flags", () => ({ ENABLE_TDS_ADMIN_VIEW: true }));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

const ROOT = process.cwd();

function routeFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name === "route.ts")
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
    .sort();
}

/** What a route that answers a list as a file holds: a CSV, an archive, or a signed link to one. */
const LIST_FILE =
  /csv|application\/(zip|x-ndjson|vnd\.)|createPrivateFinanceSignedUrl/i;

/** Under the back-office trees, or gated on a back-office surface elsewhere. */
const isBackofficeRoute = (file: string, source: string) =>
  /^app\/api\/(admin|staff)\//.test(file) ||
  /requireBackofficeSurface|withOpsAction/.test(source);

const listFileRoutes = routeFiles("app/api").filter((file) => {
  const source = readFileSync(join(ROOT, file), "utf8");
  return isBackofficeRoute(file, source) && LIST_FILE.test(source);
});

/** Every parameter any of the routes needs to reach its file. */
const QUERY =
  "format=csv&view=quarter&fy=2026-27&financialYear=2026-27&quarter=2&period=2026-10";

const routeModule = z.object({
  GET: z.custom<(req: NextRequest) => Promise<Response>>(
    (value) => typeof value === "function",
  ),
});

/** Counts the statements sent to Postgres; the pool's clients share this method. */
const statements = vi.spyOn(Client.prototype, "query");

async function signIn(role: "ADMIN" | "STAFF") {
  Object.assign(mockViewer, { id: (await seedUser(role)).userId, role });
  statements.mockClear();
}

async function download(file: string, role: "ADMIN" | "STAFF") {
  await signIn(role);
  const { GET } = routeModule.parse(await import(join(ROOT, file)));
  const params = new URLSearchParams(QUERY);
  return GET(new NextRequest(`http://test/${file}?${params}`));
}

beforeEach(() => mockSignedUrl.mockClear());

describe("a list's file is for admins", () => {
  it("is one matrix surface, held by ADMIN alone", () => {
    expect(hasBackofficePermission("ADMIN", "lists.export")).toBe(true);
    expect(hasBackofficePermission("STAFF", "lists.export")).toBe(false);
  });

  it("finds the routes that answer one", () => {
    expect(listFileRoutes).toEqual(
      expect.arrayContaining([
        "app/api/admin/compliance/gst-register/route.ts",
        "app/api/admin/compliance/tds-return/route.ts",
        "app/api/admin/disputes/route.ts",
        "app/api/admin/invoices/route.ts",
        "app/api/admin/newsletter/route.ts",
        "app/api/admin/ops-actions/route.ts",
        "app/api/admin/payments/route.ts",
        "app/api/admin/payouts/route.ts",
        "app/api/admin/refunds/route.ts",
        "app/api/admin/tds/route.ts",
      ]),
    );
  });

  it.each(listFileRoutes)("%s refuses STAFF before it reads", async (file) => {
    const res = await download(file, "STAFF");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
    expect(statements).not.toHaveBeenCalled();
    expect(mockSignedUrl).not.toHaveBeenCalled();
  });

  it.each(listFileRoutes)("%s answers an ADMIN the file", async (file) => {
    const res = await download(file, "ADMIN");
    const isFile = (res.headers.get("Content-Type") ?? "").includes("text/csv");
    expect(isFile || res.status === 302).toBe(true);
    // The count is not blind: a CSV route's reads and its audit row are seen.
    if (isFile) {
      expect(statements).toHaveBeenCalled();
      expect(
        await prisma.opsActionLog.count({
          where: { actorUserId: mockViewer.id },
        }),
      ).toBe(1);
    }
  });

  it.each(listFileRoutes.filter((file) => !file.includes("/compliance/")))(
    "%s still answers STAFF the list on screen",
    async (file) => {
      await signIn("STAFF");
      const { GET } = routeModule.parse(await import(join(ROOT, file)));
      const res = await GET(new NextRequest(`http://test/${file}?fy=2026-27`));
      expect(res.status).toBe(200);
      const body = z.record(z.string(), z.unknown()).parse(await res.json());
      expect(
        Object.values(body).some(Array.isArray),
        `no list among ${Object.keys(body).join(", ")}`,
      ).toBe(true);
    },
  );
});

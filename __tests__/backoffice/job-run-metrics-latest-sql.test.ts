/**
 * @vitest-environment node
 */

/**
 * The newest-run statement of the job metrics orders each job's runs by start
 * instant and then by id, so two runs that started in the same instant never
 * tie: the run reported as newest and the failure streak come from one order.
 */

import { expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

const mockQueryRaw = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: (sql: Prisma.Sql) => mockQueryRaw(sql),
    systemJobExecution: { groupBy: async () => [] },
  },
}));

import { readJobRunMetrics } from "@/lib/backoffice/job-run-metrics";

it("breaks a same-instant tie between two runs with the row id", async () => {
  mockQueryRaw.mockResolvedValue([]);
  await readJobRunMetrics("production", new Date("2026-12-09T06:30:00.000Z"));

  const statements = mockQueryRaw.mock.calls.map(([sql]) =>
    (sql as Prisma.Sql).sql.replace(/\s+/g, " "),
  );
  const latest = statements.filter((text) => text.includes("newest_first"));
  expect(latest).toHaveLength(1);
  expect(latest[0]).toContain(
    'WINDOW newest_first AS ( PARTITION BY "jobName" ORDER BY "startedAt" DESC, "id" DESC )',
  );
  // Both the newest row and the count of finished runs read that one window.
  expect(latest[0]).toContain("row_number() OVER newest_first AS rn");
  expect(latest[0]).toContain(") OVER newest_first AS finished");
});

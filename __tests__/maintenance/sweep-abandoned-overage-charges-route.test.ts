/**
 * @vitest-environment node
 */

/**
 * #1584 P1-CR03 — the overage-charge twin called its script with no
 * arguments, so the ticker's `?limit=` was silently dropped and the sweep
 * always ran unbounded. Pins that the twin forwards the parsed limit.
 */

import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../lib/maintenance-cron", () => ({
  assertNotInMaintenance: vi.fn(),
  MaintenanceUnavailableError: class MaintenanceUnavailableError extends Error {},
  MaintenanceActiveError: class MaintenanceActiveError extends Error {},
}));

vi.mock("../../scripts/cleanup/sweep-abandoned-overage-charges", () => ({
  sweepAbandonedOverageCharges: vi.fn(),
}));

import { POST } from "../../app/api/cleanup/[job]/route";
import { sweepAbandonedOverageCharges } from "../../scripts/cleanup/sweep-abandoned-overage-charges";

const mockSweep = sweepAbandonedOverageCharges as Mock;
const SECRET = "test-cron-secret";

describe("POST /api/cleanup/sweep-abandoned-overage-charges", () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...OLD_ENV, CRON_SECRET: SECRET };
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  it("forwards ?limit=7 to the sweep", async () => {
    mockSweep.mockResolvedValue({ scanned: 0, writtenOff: 0, failed: 0 });
    const headers = new Headers({ authorization: `Bearer ${SECRET}` });
    const nextUrl = new URL(
      "http://localhost/api/cleanup/sweep-abandoned-overage-charges?limit=7",
    );

    const res = await POST({ headers, nextUrl } as never, {
      params: Promise.resolve({ job: "sweep-abandoned-overage-charges" }),
    });

    expect(res.status).toBe(200);
    expect(mockSweep).toHaveBeenCalledWith({ limit: 7 });
  });

  it("answers 207, not success, when a charge's claim threw and it stays pending", async () => {
    mockSweep.mockResolvedValue({ scanned: 3, writtenOff: 2, failed: 1 });
    const headers = new Headers({ authorization: `Bearer ${SECRET}` });
    const nextUrl = new URL(
      "http://localhost/api/cleanup/sweep-abandoned-overage-charges",
    );

    const res = await POST({ headers, nextUrl } as never, {
      params: Promise.resolve({ job: "sweep-abandoned-overage-charges" }),
    });

    expect(res.status).toBe(207);
  });

  it("answers 200 when every charge it took was written off", async () => {
    mockSweep.mockResolvedValue({ scanned: 2, writtenOff: 2, failed: 0 });
    const headers = new Headers({ authorization: `Bearer ${SECRET}` });
    const nextUrl = new URL(
      "http://localhost/api/cleanup/sweep-abandoned-overage-charges",
    );

    const res = await POST({ headers, nextUrl } as never, {
      params: Promise.resolve({ job: "sweep-abandoned-overage-charges" }),
    });

    expect(res.status).toBe(200);
  });
});

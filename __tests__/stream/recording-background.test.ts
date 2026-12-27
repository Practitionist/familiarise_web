/** @vitest-environment node */

import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../lib/stream/recording-transfer-service", () => ({
  transferRecordings: vi.fn(),
}));
vi.mock("../../lib/maintenance-cron", () => ({
  assertNotInMaintenance: vi.fn(),
  MaintenanceActiveError: class extends Error {},
  MaintenanceUnavailableError: class extends Error {},
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));
vi.mock("../../lib/observability/job-sentry", () => ({
  initJobSentry: vi.fn(),
  flushJobSentry: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@sentry/nextjs", () => ({
  logger: { info: vi.fn() },
  flush: vi.fn().mockResolvedValue(true),
}));

import { transferRecordings } from "../../lib/stream/recording-transfer-service";
import { assertNotInMaintenance } from "../../lib/maintenance-cron";
import * as workerModule from "../../netlify/functions/recording-transfer-background.mjs";
import {
  initJobSentry,
  flushJobSentry,
} from "../../lib/observability/job-sentry";

const worker = { run: workerModule.default, config: workerModule.config };
const runTransfer = vi.mocked(transferRecordings, { deep: true });
const guard = vi.mocked(assertNotInMaintenance, { deep: true });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "worker-test-secret";
  runTransfer.mockResolvedValue({
    success: true,
    reclaimedStale: 0,
    processed: 1,
    succeeded: 1,
    failed: 0,
    exhaustedReported: 0,
    errors: [],
  });
});

afterEach(() => {
  delete process.env.CRON_SECRET;
});

function request(secret = "worker-test-secret", method = "POST") {
  return new Request(
    "https://site.test/.netlify/functions/recording-transfer-background",
    {
      method,
      headers: { authorization: `Bearer ${secret}` },
    },
  );
}

it("is a background adapter with no independent schedule", () => {
  expect(worker.config).toEqual({ background: true });
});

it("uses the shared authenticated cleanup boundary and existing implementation", async () => {
  await worker.run(request());
  expect(guard).toHaveBeenCalledWith("transfer-recordings");
  expect(runTransfer).toHaveBeenCalledTimes(1);
  expect(initJobSentry).toHaveBeenCalledTimes(1);
  expect(flushJobSentry).toHaveBeenCalledTimes(1);
});

it("never starts work for an invalid bearer or a non-POST invocation", async () => {
  await worker.run(request("wrong"));
  await worker.run(request("worker-test-secret", "GET"));
  expect(runTransfer).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
});

it("refuses a bearer that only the removed VERCEL_CRON_SECRET would have accepted", async () => {
  delete process.env.CRON_SECRET;
  process.env.VERCEL_CRON_SECRET = "legacy-secret";
  await worker.run(request("legacy-secret"));
  delete process.env.VERCEL_CRON_SECRET;
  expect(runTransfer).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
});

it("records a failed run without throwing into Netlify's retries", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  runTransfer.mockResolvedValueOnce({
    success: false,
    reclaimedStale: 0,
    processed: 1,
    succeeded: 0,
    failed: 1,
    exhaustedReported: 0,
    errors: ["copy failed"],
  });
  await expect(worker.run(request())).resolves.toBeUndefined();
  expect(flushJobSentry).toHaveBeenCalledTimes(1);
});

it("does not run the copy when the maintenance guard rejects admission", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  guard.mockRejectedValueOnce(new Error("maintenance state unavailable"));
  await expect(worker.run(request())).resolves.toBeUndefined();
  expect(runTransfer).not.toHaveBeenCalled();
});

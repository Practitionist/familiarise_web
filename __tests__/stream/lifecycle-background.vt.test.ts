/** @vitest-environment node */
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
const mockExpire = vi.hoisted(() => vi.fn());
const mockRecover = vi.hoisted(() => vi.fn());
const mockWindDown = vi.hoisted(() => vi.fn());
const mockSync = vi.hoisted(() => vi.fn());
const mockRunCreate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { systemJobExecution: { create: mockRunCreate } },
}));
vi.mock("../../lib/stream/recording-retention", () => ({
  expireRecordings: mockExpire,
}));
vi.mock("../../scripts/stream/reconcile-orphaned-recordings", () => ({
  reconcileOrphanedRecordings: mockRecover,
}));
vi.mock("../../jobs/stream/wind-down-deactivated-orgs", () => ({
  windDownDeactivatedOrgs: mockWindDown,
}));
vi.mock("../../scripts/stream/stream-sync", () => ({
  performStreamUserSync: mockSync,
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
  flushJobSentry: vi.fn().mockResolvedValue(true),
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  flush: vi.fn().mockResolvedValue(true),
  logger: { info: vi.fn() },
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
import { STREAM_LIFECYCLE_JOBS } from "../../lib/cron/schedule";
import { assertNotInMaintenance } from "../../lib/maintenance-cron";
import { flushJobSentry } from "../../lib/observability/job-sentry";
import { CronLockUnavailableError } from "../../lib/cron/cron-lock-errors";
const mocks = new Map([
  ["expire-recordings", mockExpire],
  ["reconcile-orphaned-recordings", mockRecover],
  ["wind-down-deactivated-orgs", mockWindDown],
  ["stream-sync", mockSync],
]);
// Jest cannot import an .mts entry, so it runs the CommonJS transpile against these mocks.
function loadWorker() {
  const file = path.join(
    __dirname,
    "../../netlify/functions/stream-maintenance-background.mts",
  );
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports: Partial<
    typeof import("../../netlify/functions/stream-maintenance-background.mjs")
  > = {};
  vm.runInNewContext(outputText, {
    module: { exports },
    exports,
    require,
    process,
    URL,
    console,
  });
  if (!exports.default || !exports.config)
    throw new Error("Missing worker exports");
  return { run: exports.default, config: exports.config };
}
const worker = loadWorker();
const priorSecret = process.env.CRON_SECRET;
beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "test-lifecycle";
  for (const mock of mocks.values()) mock.mockResolvedValue({ success: true });
});
afterAll(() => {
  if (priorSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = priorSecret;
});
const request = (job: string, secret = "test-lifecycle", method = "POST") =>
  new Request(
    `https://test.invalid/.netlify/functions/stream-maintenance-background?job=${job}`,
    { method, headers: { authorization: `Bearer ${secret}` } },
  );
it("has no independent schedule", () =>
  expect(worker.config).toEqual({ background: true }));
it.each(STREAM_LIFECYCLE_JOBS)(
  "executes only the selected %s core after shared admission",
  async (job) => {
    await worker.run(request(job));
    expect(assertNotInMaintenance).toHaveBeenCalledWith(job);
    for (const [name, mock] of mocks)
      expect(mock).toHaveBeenCalledTimes(name === job ? 1 : 0);
    expect(flushJobSentry).toHaveBeenCalledTimes(1);
  },
);
it.each(STREAM_LIFECYCLE_JOBS)(
  "logs a failed %s run instead of throwing into Netlify's retries",
  async (job) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.get(job)?.mockResolvedValueOnce({ success: false });
    await expect(worker.run(request(job))).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: "background-worker-failed", job, status: 500 }),
    );
    expect(flushJobSentry).toHaveBeenCalledTimes(1);
    error.mockRestore();
  },
);
it("records a refused lease, which leaves no run row of its own", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mockSync.mockRejectedValueOnce(new CronLockUnavailableError("stream-sync"));
  await worker.run(request("stream-sync"));
  expect(mockRunCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        jobName: "stream-sync",
        status: "FAILED",
      }),
    }),
  );
  mockRunCreate.mockClear();
  mockSync.mockResolvedValueOnce({ success: false });
  await worker.run(request("stream-sync"));
  expect(mockRunCreate).not.toHaveBeenCalled();
});
it("refuses off production before any work, whatever the bearer", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await worker.run(request("stream-sync"), {
    deploy: { context: "deploy-preview", id: "d1" },
  });
  for (const mock of mocks.values()) expect(mock).not.toHaveBeenCalled();
  expect(assertNotInMaintenance).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: "background-worker-refused",
      job: "stream-sync",
      reason: "off-production",
      deployContext: "deploy-preview",
    }),
  );
  log.mockRestore();
});
it("refuses wrong bearers, unknown targets and non-POST requests without executing any core", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await worker.run(request("stream-sync", "wrong"), {
    deploy: { context: "production" },
  });
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: "background-worker-refused",
      job: "stream-sync",
      reason: "unauthorized",
    }),
  );
  expect(assertNotInMaintenance).not.toHaveBeenCalled();
  await worker.run(request("transfer-recordings"));
  await worker.run(request("stream-sync", "test-lifecycle", "GET"));
  for (const mock of mocks.values()) expect(mock).not.toHaveBeenCalled();
});
it("preserves dry-run dispatch for principal sync", async () => {
  const req = request("stream-sync");
  const url = new URL(req.url);
  url.searchParams.set("dry-run", "true");
  await worker.run(new Request(url, req));
  expect(mockSync).toHaveBeenCalledWith({ dryRun: true });
});
it("refuses every core when maintenance admission fails", async () => {
  vi.mocked(assertNotInMaintenance, { deep: true }).mockRejectedValueOnce(
    new Error("maintenance unavailable"),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(worker.run(request("stream-sync"))).resolves.toBeUndefined();
  expect(mockSync).not.toHaveBeenCalled();
});

/**
 * `initJobSentry` and `flushJobSentry` are the two halves a bare-Node job or a
 * Netlify background function calls itself, so these tests pin the environment
 * gating of init and that a flush never fails the caller.
 */

// sentry.shared.config is deliberately NOT mocked: the environment gating is
// the thing under test, so it has to run for real. Only the SDK is faked.
const init = jest.fn();
const flush = jest.fn(async (_timeoutMs?: number) => true);
jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  init: (options: unknown) => init(options),
}));
jest.mock("@sentry/core", () => ({
  __esModule: true,
  flush: (timeoutMs?: number) => flush(timeoutMs),
}));

type SentryInitOptions = { enabled?: boolean; tracesSampleRate?: number };
const lastInitOptions = (): SentryInitOptions =>
  init.mock.calls.at(-1)?.[0] as SentryInitOptions;

type JobSentryModule = typeof import("../../lib/observability/job-sentry");

/** Fresh module registry each time so the one-shot `init` guard resets. */
function loadModule(): JobSentryModule {
  let mod!: JobSentryModule;
  jest.isolateModules(() => {
    // requireActual resolves through the isolated registry, so each call gets
    // fresh module state without a bare `require` (no inline disables).
    mod = jest.requireActual(
      "../../lib/observability/job-sentry",
    ) as JobSentryModule;
  });
  return mod;
}

describe("job Sentry bootstrap", () => {
  const ORIGINAL_ENV = process.env;
  let consoleError: jest.SpyInstance;
  let consoleWarn: jest.SpyInstance;
  let consoleLog: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    flush.mockImplementation(async () => true);
    process.env = { ...ORIGINAL_ENV };
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
    consoleLog = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    consoleError.mockRestore();
    consoleWarn.mockRestore();
    consoleLog.mockRestore();
  });

  describe("init", () => {
    it("initialises once even across several calls in the same process", () => {
      const { initJobSentry } = loadModule();

      initJobSentry();
      initJobSentry();

      expect(init).toHaveBeenCalledTimes(1);
    });

    it("does not throw if Sentry setup throws", () => {
      const { initJobSentry } = loadModule();
      init.mockImplementationOnce(() => {
        throw new Error("bad DSN");
      });

      expect(() => initJobSentry()).not.toThrow();
    });
  });

  describe("does not ship a developer's local run to production Sentry", () => {
    // #901 gated `next dev` off via NODE_ENV. A bare `npx tsx jobs/…` process
    // has no NODE_ENV at all, so that gate passes — and 16 jobs load
    // dotenv/config from a .env carrying a real production DSN.
    const asBareTsxProcess = () => {
      delete (process.env as Record<string, string | undefined>).NODE_ENV;
      process.env.NEXT_PUBLIC_SENTRY_DSN = "https://key@example.test/1";
    };

    it("stays disabled for a local run with no NODE_ENV and a development environment", () => {
      asBareTsxProcess();
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "development";

      loadModule().initJobSentry();

      expect(lastInitOptions().enabled).toBe(false);
    });

    it("stays disabled when the Sentry environment is not set at all", () => {
      asBareTsxProcess();
      delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;

      loadModule().initJobSentry();

      expect(lastInitOptions().enabled).toBe(false);
    });

    it("is enabled for a GitHub Actions run, which sets environment=production", () => {
      asBareTsxProcess();
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";

      loadModule().initJobSentry();

      expect(lastInitOptions().enabled).toBe(true);
    });

    it("stays disabled in a deployed environment with no DSN", () => {
      // The job gate only ever NARROWS what the shared config decided.
      asBareTsxProcess();
      delete process.env.NEXT_PUBLIC_SENTRY_DSN;
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";

      loadModule().initJobSentry();

      expect(lastInitOptions().enabled).toBe(false);
    });

    it("pins the trace sample rate instead of inheriting the NODE_ENV default", () => {
      // Without this, an unset NODE_ENV resolves to 100% sampling while the
      // events report environment: production.
      asBareTsxProcess();
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";

      loadModule().initJobSentry();

      expect(lastInitOptions().tracesSampleRate).toBe(0);
    });
  });

  describe("flush", () => {
    it("does not throw when the transport cannot be drained", async () => {
      const { flushJobSentry } = loadModule();
      flush.mockImplementation(async () => {
        throw new Error("network down");
      });

      await expect(flushJobSentry()).resolves.toBeUndefined();
    });

    it("warns when the drain TIMES OUT, which resolves false rather than throwing", async () => {
      const { flushJobSentry } = loadModule();
      flush.mockImplementation(async () => false);

      await flushJobSentry();

      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining("queued events were dropped"),
      );
    });

    it("uses the shared default budget, and honours an override", async () => {
      const { flushJobSentry, JOB_FLUSH_TIMEOUT_MS } = loadModule();

      await flushJobSentry();
      await flushJobSentry(30_000);

      expect(flush).toHaveBeenNthCalledWith(1, JOB_FLUSH_TIMEOUT_MS);
      expect(flush).toHaveBeenNthCalledWith(2, 30_000);
    });
  });
});

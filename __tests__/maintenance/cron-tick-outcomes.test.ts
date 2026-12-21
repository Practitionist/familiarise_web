/** @jest-environment node */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { dueTargets, isFirstDueTickOfHour } from "../../lib/cron/schedule";
import { NO_SCHEDULING_AGES } from "../fixtures/scheduling-ages-idle";

type Ticker = typeof import("../../netlify/functions/cron-tick.mjs");

function load(fetchImpl: typeof fetch): Ticker {
  const source = fs.readFileSync(
    path.join(__dirname, "../../netlify/functions/cron-tick.mts"),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} };
  vm.runInNewContext(outputText, {
    module: mod,
    exports: mod.exports,
    require,
    process,
    setTimeout,
    clearTimeout,
    AbortController,
    Response,
    URL,
    Date,
    console,
    fetch: fetchImpl,
  });
  return Object.assign(Object.create(null), mod.exports);
}

describe("ticker execution outcomes", () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = {
      NODE_ENV: "test",
      CRON_SECRET: "test",
      CRON_TICK_BASE_URL: "https://app.test",
      NEXT_PUBLIC_SENTRY_DSN: "https://key@sentry.test/1",
    };
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-10-22T06:00:00Z"));
  });
  afterEach(() => {
    process.env = originalEnv;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("does not classify a partial failure as healthy even on an ordinary target", () => {
    const ticker = load(jest.fn());
    expect(
      ticker.bucketFor(207, false, "release-earnings", "partial_failure"),
    ).toBe("failed");
    expect(ticker.bucketFor(503, false, "release-earnings", "held")).toBe(
      "held",
    );
  });

  it("preserves partial payout failure even with a success header", () => {
    expect(
      load(jest.fn()).bucketFor(207, false, "process-payouts", "success"),
    ).toBe("failed");
  });

  it("separates background admission from completed targets and never admits an ordinary 202", async () => {
    const fetchImpl = jest.fn(
      async (input: string | URL | Request) =>
        new Response("{}", {
          status: String(input).includes("recording-transfer-background")
            ? 202
            : 200,
        }),
    );
    const ticker = load(fetchImpl);
    const response = await ticker.default(new Request("https://tick.test"));
    const body = await response.json();
    expect(body.accepted).toEqual(["transfer-recordings"]);
    expect(body.ok).not.toContain("transfer-recordings");
    expect(body.failed).toEqual([]);
    expect(ticker.bucketFor(202, false, "release-earnings")).toBe("failed");
  });

  it("reports rejected check-ins without re-firing completed targets", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return url.includes("sentry.test")
        ? new Response("rejected", { status: 403 })
        : new Response("{}", {
            status: url.includes("recording-transfer-background") ? 202 : 200,
            headers: { "X-Job-Outcome": "success" },
          });
    });
    const ticker = load(fetchImpl);
    const response = await ticker.default(new Request("https://tick.test"));
    expect(response.status).toBe(200);
    const expectedTargets = dueTargets(new Date());
    // Targets, the slot claim, the background outcome read, the finish report and the check-in.
    expect(fetchImpl).toHaveBeenCalledTimes(expectedTargets.length + 4);
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: "cron-checkin-rejected", status: 403 }),
    );
  });

  it("stands down on any deploy context other than production", async () => {
    const fetchImpl = jest.fn(async () => new Response("{}"));
    jest.spyOn(console, "log").mockImplementation(() => {});
    const res = await load(fetchImpl).default(
      new Request("https://tick.test"),
      { deploy: { context: "branch-deploy", id: "d1" } },
    );
    expect(await res.json()).toEqual({
      skipped: true,
      deployContext: "branch-deploy",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("serves the intended slot when delivered up to a minute early or four minutes late", async () => {
    const claimedSlots: string[] = [];
    const ticker = load(
      jest.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/health/jobs/tick") {
          claimedSlots.push(url.searchParams.get("slot") ?? "");
          return new Response(JSON.stringify({ claim: "duplicate" }));
        }
        return new Response("{}");
      }),
    );
    jest.spyOn(console, "log").mockImplementation(() => {});
    for (const at of [
      "2026-10-22T06:04:20Z",
      "2026-10-22T06:05:02Z",
      "2026-10-22T06:08:50Z",
    ]) {
      jest.setSystemTime(new Date(at));
      const body = await (
        await ticker.default(new Request("https://tick.test"))
      ).json();
      expect(body.tickId).toBe(
        ticker.tickIdForSlot(new Date("2026-10-22T06:05:00Z")),
      );
    }
    expect(claimedSlots).toEqual(
      Array.from({ length: 3 }, () => "2026-10-22T06:05:00.000Z"),
    );
  });

  it("sends its host and deploy with the claim, so the slot row says who claimed it", async () => {
    const claims: URL[] = [];
    const ticker = load(
      jest.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/health/jobs/tick") claims.push(url);
        return new Response(JSON.stringify({ claim: "duplicate" }));
      }),
    );
    jest.spyOn(console, "log").mockImplementation(() => {});
    await ticker.default(new Request("https://tick.test"), {
      deploy: { context: "production", id: "deploy-42" },
    });
    expect(claims[0].searchParams.get("host")).toBe("netlify");
    expect(claims[0].searchParams.get("release")).toBe("deploy-42");
  });

  it("reports its dispatch counts after fan-out and carries the sampled gauges, or marks them unknown", async () => {
    const ages = {
      refundsOwed: 60,
      payoutsStuck: 0,
      dunningNotices: 0,
      disputesDue: 0,
      webhookEvents: 0,
      emailRetries: 0,
      notificationRetries: 0,
      chatMarks: 0,
      chatDirty: 0,
      parkedCaptures: 0,
      ...NO_SCHEDULING_AGES,
      unpaidTrialHolds: 5_400,
    };
    const reports: unknown[] = [];
    const ticker = (finish: () => Response) =>
      load(
        jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/health/jobs/tick") {
            if (init?.method === "PATCH") {
              reports.push(JSON.parse(String(init.body)));
              return finish();
            }
            return new Response(JSON.stringify({ claim: "owned", idle: [] }));
          }
          return new Response("{}", {
            status: url.pathname.includes("-background") ? 202 : 200,
          });
        }),
      );
    jest.spyOn(console, "log").mockImplementation(() => {});
    const sampled = await (
      await ticker(
        () =>
          new Response(
            JSON.stringify({
              recorded: true,
              pendingAges: ages,
              sampledAt: "2026-10-22T06:00:03.000Z",
            }),
          ),
      ).default(new Request("https://tick.test"))
    ).json();
    expect(reports[0]).toMatchObject({
      claim: "owned",
      admitted: dueTargets(new Date()).length,
      skippedIdle: [],
      deferred: 0,
    });
    expect(sampled.oldestPendingAgeS).toEqual(ages);
    expect(sampled.pendingAgesSampledAt).toBe("2026-10-22T06:00:03.000Z");

    const unknown = await (
      await ticker(
        () =>
          new Response(
            JSON.stringify({
              recorded: true,
              pendingAges: null,
              sampledAt: null,
            }),
          ),
      ).default(new Request("https://tick.test"))
    ).json();
    expect(unknown.oldestPendingAgeS).toBeUndefined();

    // A sample whose scheduling reads did not run still carries its money gauges.
    const {
      unpaidTrialHolds: _read,
      rescheduleProposals: _unread,
      ...withoutTwo
    } = ages;
    const partial = await (
      await ticker(
        () =>
          new Response(
            JSON.stringify({
              recorded: true,
              pendingAges: withoutTwo,
              sampledAt: "2026-10-22T06:00:03.000Z",
            }),
          ),
      ).default(new Request("https://tick.test"))
    ).json();
    expect(partial.oldestPendingAgeS).toStrictEqual(withoutTwo);
    expect(partial.pendingAgesSampledAt).toBe("2026-10-22T06:00:03.000Z");
  });

  it("sends its finish report before waiting on the background history, so a slow history read cannot lose the idle evidence", async () => {
    const calls: string[] = [];
    let answerHistory: () => void = () => {};
    const ticker = load(
      jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/health/jobs/tick") {
          calls.push(init?.method ?? "POST");
          return init?.method === "PATCH"
            ? new Response(
                JSON.stringify({
                  recorded: true,
                  pendingAges: null,
                  sampledAt: null,
                }),
              )
            : new Response(JSON.stringify({ claim: "owned", idle: [] }));
        }
        if (url.pathname === "/api/health/jobs/streaks") {
          calls.push("history");
          await new Promise<void>((resolve) => (answerHistory = resolve));
          return new Response("{}");
        }
        return new Response("{}", {
          status: url.pathname.includes("-background") ? 202 : 200,
        });
      }),
    );
    jest.spyOn(console, "log").mockImplementation(() => {});
    const tick = ticker.default(new Request("https://tick.test"));
    await jest.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["POST", "PATCH", "history"]);
    answerHistory();
    await tick;
  });

  it("stands down on an already-claimed slot and retries a connection failure once", async () => {
    const duplicate = jest.fn(async (input: string | URL | Request) =>
      String(input).includes("/api/health/jobs/tick")
        ? new Response(JSON.stringify({ claim: "duplicate" }))
        : new Response("{}"),
    );
    const skipped = await load(duplicate).default(
      new Request("https://tick.test"),
    );
    expect(await skipped.json()).toMatchObject({ duplicate: true });
    expect(duplicate).toHaveBeenCalledTimes(1);

    const target = dueTargets(new Date()).find(
      (name) => name !== "transfer-recordings",
    );
    let dropped = false;
    const flaky = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes(`/api/cleanup/${target}`) && !dropped) {
        dropped = true;
        throw new TypeError("fetch failed");
      }
      return new Response("{}", {
        status: url.includes("-background") ? 202 : 200,
      });
    });
    jest.spyOn(console, "log").mockImplementation(() => {});
    const body = await (
      await load(flaky).default(new Request("https://tick.test"))
    ).json();
    expect(body.ok).toContain(target);
    expect(body.failed).toEqual([]);
  });

  it("skips only the due targets the claim names idle, and dispatches all when the probe is unreadable", async () => {
    const due = dueTargets(new Date());
    const idleName = due.find((name) => name !== "transfer-recordings");
    const dispatched: string[] = [];
    const ticker = (claim: () => Response) =>
      load(
        jest.fn(async (input: string | URL | Request) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/health/jobs/tick") return claim();
          if (
            url.pathname.startsWith("/api/cleanup/") ||
            url.pathname.startsWith("/.netlify/functions/")
          ) {
            dispatched.push(url.pathname.split("/").pop() ?? "");
          }
          return new Response("{}", {
            status: url.pathname.includes("-background") ? 202 : 200,
          });
        }),
      );
    jest.spyOn(console, "log").mockImplementation(() => {});
    const skipping = await (
      await ticker(
        () =>
          new Response(
            JSON.stringify({ claim: "owned", idle: [idleName, "not-due"] }),
          ),
      ).default(new Request("https://tick.test"))
    ).json();
    expect(skipping.skippedIdle).toEqual([idleName]);
    expect(dispatched).not.toContain(idleName);
    expect(dispatched).toHaveLength(due.length - 1);

    expect(skipping.claim).toBe("owned");

    dispatched.length = 0;
    const failOpen = await (
      await ticker(() => {
        throw new TypeError("fetch failed");
      }).default(new Request("https://tick.test"))
    ).json();
    expect(failOpen.skippedIdle).toEqual([]);
    expect(failOpen.claim).toBe("uncertain");
    expect(dispatched).toHaveLength(due.length);
  });

  it("drill (e): an unreadable fleet switch still runs the tick, logs it and counts it in the summary", async () => {
    process.env = {
      ...process.env,
      UPSTASH_REDIS_REST_URL: "https://redis.test",
      UPSTASH_REDIS_REST_TOKEN: "tok",
    };
    const dispatched: string[] = [];
    const fetchImpl = jest.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.host === "redis.test") {
        return new Response(JSON.stringify({ error: "ERR" }), { status: 502 });
      }
      if (url.pathname.startsWith("/api/cleanup/")) {
        dispatched.push(url.pathname.split("/").pop() ?? "");
      }
      return new Response("{}", {
        status: url.pathname.includes("-background") ? 202 : 200,
      });
    });
    jest.spyOn(console, "log").mockImplementation(() => {});
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (
      await load(fetchImpl).default(new Request("https://tick.test"))
    ).json();

    expect(body.fleetSwitch).toBe("unreadable");
    expect(body.skipped).toBeUndefined();
    expect(dispatched.length).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: "cron-tick-fleet-switch-unreadable",
        reason: "http",
        status: 502,
      }),
    );
  });

  it("stands down and records a read switch when the key names another value", async () => {
    process.env = {
      ...process.env,
      UPSTASH_REDIS_REST_URL: "https://redis.test",
      UPSTASH_REDIS_REST_TOKEN: "tok",
    };
    const fetchImpl = jest.fn(async (input: string | URL | Request) =>
      String(input).includes("redis.test")
        ? new Response(JSON.stringify({ result: "paused-prelaunch" }))
        : new Response("{}"),
    );
    jest.spyOn(console, "log").mockImplementation(() => {});

    const body = await (
      await load(fetchImpl).default(new Request("https://tick.test"))
    ).json();

    expect(body).toEqual({
      skipped: true,
      otherPlatform: "paused-prelaunch",
      fleetSwitch: "read",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the first failure when the retry meets the crashed call's lease", async () => {
    // A repeat tick of the hour, so the failure skips the Sentry alert path.
    jest.setSystemTime(new Date("2026-10-22T06:30:00Z"));
    const now = new Date();
    const target = dueTargets(now).find(
      (name) =>
        name !== "transfer-recordings" && !isFirstDueTickOfHour(name, now),
    );
    expect(target).toBeDefined();
    let calls = 0;
    const crashed = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes(`/api/cleanup/${target}`)) {
        calls += 1;
        if (calls === 1) throw new TypeError("fetch failed");
        return new Response("{}", { status: 409 });
      }
      return new Response("{}", {
        status: url.includes("-background") ? 202 : 200,
      });
    });
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    const body = await (
      await load(crashed).default(new Request("https://tick.test"))
    ).json();
    expect(calls).toBe(2);
    expect(body.failed).toEqual([{ name: target, status: 0 }]);
    expect(body.lockHeld).toEqual([]);
  });

  describe("Better Stack summary line", () => {
    beforeEach(() => {
      process.env = {
        ...process.env,
        ENABLE_BETTERSTACK_TELEMETRY: "true",
        BETTERSTACK_SOURCE_TOKEN: "tok",
        BETTERSTACK_INGEST_URL: "https://ingest.betterstack.test",
      };
    });

    it("logs the status of a rejected summary without the token", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const fetchImpl = jest.fn(async (input: string | URL | Request) =>
        String(input).includes("betterstack.test")
          ? new Response("bad token", { status: 401 })
          : new Response("{}", {
              status: String(input).includes("recording-transfer-background")
                ? 202
                : 200,
            }),
      );
      await load(fetchImpl).default(new Request("https://tick.test"));
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: "betterstack-ingest-rejected",
          status: 401,
          message: "cron-tick summary",
        }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("tok");
    });

    it("emits an error summary when CRON_SECRET is missing", async () => {
      jest.spyOn(console, "error").mockImplementation(() => {});
      jest.useRealTimers();
      delete process.env.CRON_SECRET;
      delete process.env.NEXT_PUBLIC_SENTRY_DSN;
      const fetchImpl = jest.fn(
        async (_input: string | URL | Request, _init?: RequestInit) =>
          new Response("{}", { status: 202 }),
      );
      await load(fetchImpl).default(new Request("https://tick.test"));
      const summary = fetchImpl.mock.calls.find(([input]) =>
        String(input).includes("betterstack.test"),
      );
      expect(summary).toBeDefined();
      const payload = JSON.parse(String(summary?.[1]?.body));
      expect(payload.level).toBe("error");
      expect(payload.error).toMatch(/CRON_SECRET is not set/);
      expect(payload.pendingAgesUnknown).toBe(true);
      expect(payload.fleetSwitch).toBe("unreadable");
    });
  });
});

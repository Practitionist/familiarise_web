/**
 * @vitest-environment node
 */

/**
 * Request-level idempotency for money mutations (lib/api/idempotency.ts).
 *
 * The gateway headers (X-Refund-Idempotency, X-Payout-Idempotency) are keyed
 * off rows we create first, so a duplicate REQUEST still mints a second row
 * with a second gateway key and the gateway honours both. These assert the
 * layer that stops the duplicate one step earlier.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
const store = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const keyOf = vi.hoisted(
  () =>
    (w: { scope_key_userId: { scope: string; key: string; userId: string } }) =>
      `${w.scope_key_userId.scope}|${w.scope_key_userId.key}|${w.scope_key_userId.userId}`,
);

const sameValue = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : a === b;
/** The stored row a flat compare-and-set `where` matches on every field, if any. */
function matchingKey(where: Record<string, unknown>): string | null {
  const k = `${where.scope}|${where.key}|${where.userId}`;
  const row = store.get(k);
  if (!row) return null;
  return Object.entries(where).every(([field, value]) =>
    sameValue(row[field], value),
  )
    ? k
    : null;
}

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    idempotencyRecord: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const k = `${data.scope}|${data.key}|${data.userId}`;
        if (store.has(k)) {
          throw Object.assign(new Error("Unique constraint failed"), {
            code: "P2002",
          });
        }
        store.set(k, { ...data, completedAt: null });
        return store.get(k);
      }),
      findUnique: vi.fn(
        async ({ where }: { where: never }) => store.get(keyOf(where)) ?? null,
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: never;
          data: Record<string, unknown>;
        }) => {
          const k = keyOf(where);
          store.set(k, { ...(store.get(k) ?? {}), ...data });
          return store.get(k);
        },
      ),
      delete: vi.fn(async ({ where }: { where: never }) => {
        store.delete(keyOf(where));
        return {};
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const k = matchingKey(where);
          if (!k) return { count: 0 };
          store.set(k, { ...store.get(k), ...data });
          return { count: 1 };
        },
      ),
      deleteMany: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const k = matchingKey(where);
          if (k) store.delete(k);
          return { count: k ? 1 : 0 };
        },
      ),
    },
  },
}));

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest, NextResponse } from "next/server";
import {
  IN_FLIGHT_LEASE_MS,
  withIdempotency,
  type IdempotencyOptions,
} from "../../lib/api/idempotency";
import { REQUEST_DEADLINE_MS } from "../../lib/api/request-budget";

function req(body: unknown, key?: string): NextRequest {
  return new NextRequest("https://x.test/api/admin/refunds", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

const OPTS = { scope: "admin.refund", userId: "user_1" };
const KEY = "idem-key-0000001";

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

describe("withIdempotency", () => {
  it("runs the handler unchanged when no key is supplied", async () => {
    const handler = vi.fn(async () => NextResponse.json({ ok: true }));

    await withIdempotency(req({ a: 1 }), OPTS, handler);
    await withIdempotency(req({ a: 1 }), OPTS, handler);

    // No key means no dedupe — existing clients must not change behaviour.
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("runs the handler exactly once for a repeated key and replays the response", async () => {
    const handler = vi.fn(async () =>
      NextResponse.json({ refundId: "rf_1" }, { status: 201 }),
    );

    const first = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);
    const second = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual({ refundId: "rf_1" });
    expect(second.headers.get("Idempotent-Replay")).toBe("true");
  });

  it("rejects the same key used with a different body", async () => {
    const handler = vi.fn(async () => NextResponse.json({ ok: true }));

    await withIdempotency(req({ amountPaise: 100 }, KEY), OPTS, handler);
    const clash = await withIdempotency(
      req({ amountPaise: 999999 }, KEY),
      OPTS,
      handler,
    );

    // Replaying the first response here would tell the caller their ₹9,999.99
    // refund succeeded when a ₹1.00 one did.
    expect(clash.status).toBe(422);
    expect((await clash.json()).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("isolates keys by scope and by user", async () => {
    const handler = vi.fn(async () => NextResponse.json({ ok: true }));

    await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);
    await withIdempotency(
      req({ a: 1 }, KEY),
      { scope: "org.payout.create", userId: "user_1" },
      handler,
    );
    await withIdempotency(
      req({ a: 1 }, KEY),
      { scope: "admin.refund", userId: "user_2" },
      handler,
    );

    // One key reused across two operations, or by two users, must not replay.
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("frees the key when the handler returns a failure, so the caller can retry", async () => {
    const handler = vi
      .fn()
      .mockResolvedValueOnce(
        NextResponse.json({ error: "gateway down" }, { status: 502 }),
      )
      .mockResolvedValueOnce(NextResponse.json({ refundId: "rf_2" }));

    const failed = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);
    expect(failed.status).toBe(502);

    const retried = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);
    expect(retried.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("409s a concurrent duplicate while the first request is still in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const handler = vi.fn(async () => {
      await gate;
      return NextResponse.json({ refundId: "rf_3" });
    });

    const inFlight = withIdempotency(req({ a: 1 }, KEY), OPTS, handler);
    // Second request arrives before the first completes.
    const concurrent = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);

    expect(concurrent.status).toBe(409);
    expect((await concurrent.json()).code).toBe("IDEMPOTENCY_IN_FLIGHT");

    release();
    await inFlight;
    expect(handler).toHaveBeenCalledTimes(1);
  });

  describe("a claim is taken, completed and freed only by its own holder", async () => {
    const STORE_KEY = `${OPTS.scope}|${KEY}|${OPTS.userId}`;
    const bodyHash = (body: unknown) =>
      createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const p2002 = () =>
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    const records = (
      (await import("../../lib/prisma")) as unknown as {
        default: {
          idempotencyRecord: { create: Mock; findUnique: Mock };
        };
      }
    ).default.idempotencyRecord;

    it("two retries that read one expired claim: one takes it over and runs, the other is told it is in flight", async () => {
      const expired = {
        ...OPTS,
        key: KEY,
        requestHash: bodyHash({ a: 1 }),
        completedAt: new Date("2020-01-01T00:00:00.000Z"),
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
        expiresAt: new Date("2020-01-02T00:00:00.000Z"),
      };
      store.set(STORE_KEY, expired);
      // Both retries read the expired row before either writes.
      records.findUnique
        .mockResolvedValueOnce({ ...expired })
        .mockResolvedValueOnce({ ...expired });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const handler = vi.fn(async () => {
        await gate;
        return NextResponse.json({ moved: true });
      });

      const racing = Promise.all([
        withIdempotency(req({ a: 1 }, KEY), OPTS, handler),
        withIdempotency(req({ a: 1 }, KEY), OPTS, handler),
      ]);
      await new Promise((r) => setTimeout(r, 0));
      release();
      const statuses = (await racing).map((r) => r.status).sort();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(statuses).toEqual([200, 409]);
    });

    it("a handler that finishes after its claim passed to a newer request neither overwrites nor deletes the newer receipt", async () => {
      const newer = {
        ...OPTS,
        key: KEY,
        requestHash: bodyHash({ a: 2 }),
        completedAt: new Date(),
        createdAt: new Date(Date.now() + 5_000),
        expiresAt: new Date(Date.now() + 86_400_000),
        responseStatus: 200,
        responseBody: { from: "newer" },
      };
      for (const late of [
        async () => NextResponse.json({ from: "older" }),
        async () => {
          throw new Error("late failure");
        },
        async () => NextResponse.json({ error: "late" }, { status: 409 }),
      ]) {
        store.clear();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const older = withIdempotency(req({ a: 1 }, KEY), OPTS, async () => {
          await gate;
          return late();
        }).catch(() => null);
        await new Promise((r) => setTimeout(r, 0));
        // The older claim lapsed and a newer request holds the key now.
        store.set(STORE_KEY, { ...newer });
        release();
        await older;

        expect(store.get(STORE_KEY)).toEqual(newer);
      }
    });

    it("a claim that vanishes between the refused insert and the read is claimed again, never run unclaimed", async () => {
      records.create.mockRejectedValueOnce(p2002());
      const handler = vi.fn(async () => NextResponse.json({ moved: true }));

      const first = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);
      const retry = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);

      expect(first.status).toBe(200);
      expect(retry.headers.get("Idempotent-Replay")).toBe("true");
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("a claim that keeps vanishing answers in-flight instead of running unclaimed", async () => {
      records.create
        .mockRejectedValueOnce(p2002())
        .mockRejectedValueOnce(p2002());
      const handler = vi.fn(async () => NextResponse.json({ moved: true }));

      const res = await withIdempotency(req({ a: 1 }, KEY), OPTS, handler);

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("IDEMPOTENCY_IN_FLIGHT");
      expect(handler).not.toHaveBeenCalled();
    });
  });

  it("rejects a key shorter than the gateway minimum", async () => {
    const handler = vi.fn(async () => NextResponse.json({ ok: true }));

    const res = await withIdempotency(req({ a: 1 }, "short"), OPTS, handler);

    expect(res.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("an unsettled claim is in flight only for its lease", async () => {
  const T0 = Date.UTC(2026, 11, 17, 9);
  const STORE_KEY = `${OPTS.scope}|${KEY}|${OPTS.userId}`;
  const records = (
    (await import("../../lib/prisma")) as unknown as {
      default: { idempotencyRecord: { findUnique: Mock } };
    }
  ).default.idempotencyRecord;
  /** A door whose handler refuses or replays when it runs again after its own commit. */
  const RERUN_SAFE = { ...OPTS, rerunSafe: true };
  const send = (
    handler: () => Promise<NextResponse>,
    body: unknown = { a: 1 },
    opts: IdempotencyOptions = RERUN_SAFE,
  ) => withIdempotency(req(body, KEY), opts, handler);
  const answers = (from: string) => async () => NextResponse.json({ from });
  /** A handler whose process died: it never returns, so its claim is never settled. */
  const crashed = () => new Promise<NextResponse>(() => {});
  /** Lets a claim whose handler is still running get as far as its handler. */
  const claimed = async (pending: Promise<unknown>) => {
    void pending.catch(() => null);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  beforeEach(() => vi.useFakeTimers({ now: T0 }));
  afterEach(() => vi.useRealTimers());

  it("the lease is twice the request budget, so longer than any budgeted handler runs", () => {
    expect(IN_FLIGHT_LEASE_MS).toBe(2 * REQUEST_DEADLINE_MS);
  });

  it("a claim carries its lease, and keeps the 24-hour retention", async () => {
    await claimed(send(crashed));

    expect(store.get(STORE_KEY)).toMatchObject({
      completedAt: null,
      lockedUntilAt: new Date(T0 + IN_FLIGHT_LEASE_MS),
      expiresAt: new Date(T0 + 24 * 60 * 60 * 1000),
    });
  });

  it("a crashed claim is taken over once its lease has passed, and not a millisecond before", async () => {
    await claimed(send(crashed));
    const retry = vi.fn(answers("retry"));

    vi.setSystemTime(T0 + IN_FLIGHT_LEASE_MS - 1);
    const early = await send(retry);
    expect(early.status).toBe(409);
    expect((await early.json()).code).toBe("IDEMPOTENCY_IN_FLIGHT");
    expect(retry).not.toHaveBeenCalled();

    vi.setSystemTime(T0 + IN_FLIGHT_LEASE_MS);
    const late = await send(retry);
    expect(late.status).toBe(200);
    expect(await late.json()).toEqual({ from: "retry" });
    expect(retry).toHaveBeenCalledTimes(1);
    // The takeover is a claim of its own: a fresh lease, and a receipt once settled.
    const replay = await send(retry);
    expect(replay.headers.get("Idempotent-Replay")).toBe("true");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("a takeover runs under the first run's operation id; a freed or expired key gets a new one", async () => {
    const ids: (string | null)[] = [];
    const run =
      (answer: () => Promise<NextResponse>) =>
      (_body: unknown, operationId: string | null) => {
        ids.push(operationId);
        return answer();
      };
    const sendAs = (answer: () => Promise<NextResponse>) =>
      withIdempotency(req({ a: 1 }, KEY), RERUN_SAFE, run(answer));

    await claimed(sendAs(crashed));
    vi.setSystemTime(T0 + IN_FLIGHT_LEASE_MS);
    // The retry takes over, is refused, and so frees the key.
    await sendAs(async () => NextResponse.json({}, { status: 409 }));
    await sendAs(answers("fresh"));
    vi.setSystemTime(T0 + 3 * 24 * 60 * 60 * 1000);
    await sendAs(answers("after expiry"));

    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
  });

  it("two retries that read one lapsed claim: exactly one takes it over and runs", async () => {
    await claimed(send(crashed));
    vi.setSystemTime(T0 + IN_FLIGHT_LEASE_MS + 1_000);
    const lapsed = { ...store.get(STORE_KEY) };
    // Both retries read the lapsed claim before either writes.
    records.findUnique
      .mockResolvedValueOnce({ ...lapsed })
      .mockResolvedValueOnce({ ...lapsed });
    const retry = vi.fn(answers("retry"));

    const statuses = (await Promise.all([send(retry), send(retry)]))
      .map((r) => r.status)
      .sort();

    expect(retry).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([200, 409]);
  });

  it("a door that is not rerun-safe keeps a crashed claim in flight until the key expires", async () => {
    await claimed(send(crashed, { a: 1 }, OPTS));
    expect(store.get(STORE_KEY)).toMatchObject({
      lockedUntilAt: new Date(T0 + 24 * 60 * 60 * 1000),
    });
    const retry = vi.fn(answers("retry"));

    vi.setSystemTime(T0 + 60 * IN_FLIGHT_LEASE_MS);
    const blocked = await send(retry, { a: 1 }, OPTS);
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).code).toBe("IDEMPOTENCY_IN_FLIGHT");
    expect(retry).not.toHaveBeenCalled();

    vi.setSystemTime(T0 + 24 * 60 * 60 * 1000);
    expect((await send(retry, { a: 1 }, OPTS)).status).toBe(200);
  });

  it("a claim written with no lease is in flight until the key expires", async () => {
    await claimed(send(crashed));
    store.set(STORE_KEY, { ...store.get(STORE_KEY), lockedUntilAt: null });
    const retry = vi.fn(answers("retry"));

    vi.setSystemTime(T0 + 60 * IN_FLIGHT_LEASE_MS);
    expect((await send(retry)).status).toBe(409);
    expect(retry).not.toHaveBeenCalled();
  });

  it("a settled claim still replays its receipt long after the lease", async () => {
    const handler = vi.fn(answers("first"));
    await send(handler);

    vi.setSystemTime(T0 + 60 * IN_FLIGHT_LEASE_MS);
    const replay = await send(handler);

    expect(replay.headers.get("Idempotent-Replay")).toBe("true");
    expect(await replay.json()).toEqual({ from: "first" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("a lapsed claim retried with a different body is still refused, never taken over", async () => {
    await claimed(send(crashed));
    vi.setSystemTime(T0 + IN_FLIGHT_LEASE_MS);
    const retry = vi.fn(answers("retry"));

    const clash = await send(retry, { a: 2 });

    expect(clash.status).toBe(422);
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([
    ["success", async () => NextResponse.json({ from: "superseded" })],
    [
      "refusal",
      async () => NextResponse.json({ error: "late" }, { status: 409 }),
    ],
    [
      "throw",
      async (): Promise<NextResponse> => {
        throw new Error("late failure");
      },
    ],
  ])(
    "a superseded attempt's late %s neither overwrites nor frees the winner's receipt",
    async (_how, lateAnswer) => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const superseded = send(async () => {
        await gate;
        return lateAnswer();
      }).catch(() => null);
      await claimed(superseded);

      vi.setSystemTime(T0 + IN_FLIGHT_LEASE_MS);
      await send(answers("winner"));
      const receipt = { ...store.get(STORE_KEY) };
      release();
      await superseded;

      expect(store.get(STORE_KEY)).toEqual(receipt);
      const replay = await send(answers("never runs"));
      expect(await replay.json()).toEqual({ from: "winner" });
    },
  );
});

describe("each door behind the wrapper declares whether a second run is safe", () => {
  const ROOT = join(__dirname, "..", "..");
  /** The door's file, and whether a crashed claim on it is taken over after the lease. */
  const DOORS: ReadonlyArray<[file: string, rerunSafe: boolean]> = [
    // A second run finds the session no longer scheduled and refuses.
    ["lib/booking/plan-session-door.ts", true],
    // The app's onboarding submits: a second run finds onboarding completed and answers as done.
    ["lib/mobile/v1/idempotency.ts", true],
    // A second run finds the remedy already claimed and refuses.
    ["app/api/incidents/remedies/[remedyId]/rebook/route.ts", true],
    // A second run finds the request the first one opened and finishes from it.
    ["app/api/appointments/[appointmentId]/reschedule/route.ts", true],
    // A second run finds each session already moved and answers the first move.
    ["app/api/appointments/[appointmentId]/move-sessions/route.ts", true],
    ["app/api/appointments/[appointmentId]/add-sessions/route.ts", true],
    // A second run answers with the extra already at that time.
    ["app/api/appointments/[appointmentId]/extra-sessions/route.ts", true],
    // The same record, on the extra's one session.
    [
      "app/api/appointments/[appointmentId]/extra-sessions/[extraId]/move/route.ts",
      true,
    ],
    // The move's history row carries the operation's id, so a second run answers as the first did.
    ["app/api/appointments/[appointmentId]/retime-series/route.ts", true],
  ];

  function sourceFiles(dir: string): string[] {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(
      (entry) => {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) return sourceFiles(path);
        return /\.tsx?$/.test(entry.name) ? [path] : [];
      },
    );
  }

  it.each(DOORS)("%s: rerunSafe %s", (file, rerunSafe) => {
    const source = readFileSync(join(ROOT, file), "utf8");
    // A platform operator's release writes no request, so that one claim is never taken over.
    expect(
      /rerunSafe: (?:true|!isPrivileged\(session\.user\.role\))/.test(source),
    ).toBe(rerunSafe);
  });

  it("no door uses the wrapper without being listed here", () => {
    const callers = ["app", "lib"]
      .flatMap(sourceFiles)
      .filter(
        (file) =>
          file !== "lib/api/idempotency.ts" &&
          /\bwithIdempotency\(/.test(readFileSync(join(ROOT, file), "utf8")),
      );
    expect(callers.sort()).toEqual(DOORS.map(([file]) => file).sort());
  });
});

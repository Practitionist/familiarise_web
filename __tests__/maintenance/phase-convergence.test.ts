/**
 * @jest-environment node
 */

// Invariant: once the Postgres window changes, every instance enforces it within one
// 15-second cache period; a Redis mirror left stale by a failed publish is rewritten
// by the next Node phase read, and the edge follows it within one more period.

import type * as EdgeModule from "@/lib/maintenance-edge";
import type * as CronModule from "@/lib/maintenance-cron";
import type * as MaintenanceModule from "@/lib/maintenance";

type Edge = typeof EdgeModule;
type Cron = typeof CronModule;
type Maintenance = typeof MaintenanceModule;

const BOUND_MS = 15_000;
const REDIS_URL = "https://redis.example";
const PHASE_KEY = "maintenance:phase";

const mockStore = new Map<string, string>();
const mockRedisDown = { value: false };
const mockDbDown = { value: false };
const mockCommands: string[] = [];
// A held mirror write is aborted for its caller at once, but Upstash applies it when the test releases it.
const mockHold: { gate: Promise<void> | null; landed: Promise<void> | null } = {
  gate: null,
  landed: null,
};
const mockWriteError = { value: null as Error | null };

type Row = {
  id: string;
  phase: "OFF" | "DEGRADED" | "OFFLINE";
  organizationId: string | null;
  reason: string | null;
  estimatedEnd: Date | null;
  bypassSecret: string | null;
  betterstackIncidentId: string | null;
  offlineActivatedAt: Date | null;
};
const mockWindows: Row[] = [];

function mockActive(): Row | null {
  return (
    [...mockWindows]
      .reverse()
      .find((w) => w.organizationId === null && w.phase !== "OFF") ?? null
  );
}

async function mockMirrorWrite<T>(apply: () => T): Promise<T> {
  if (mockWriteError.value) throw mockWriteError.value;
  const gate = mockHold.gate;
  if (!gate) return apply();
  mockHold.gate = null;
  mockHold.landed = gate.then(() => {
    apply();
  });
  throw Object.assign(new Error("The operation was aborted due to timeout"), {
    name: "TimeoutError",
  });
}

function mockRedisCall(name: string): void {
  mockCommands.push(name);
  if (mockRedisDown.value) throw new Error("upstash unreachable");
}

const mockWindowModel = {
  findFirst: async () => {
    if (mockDbDown.value) throw new Error("connection refused");
    return mockActive();
  },
  update: async ({
    where,
    data,
  }: {
    where: { id: string };
    data: Partial<Row>;
  }) => {
    const row = mockWindows.find((w) => w.id === where.id);
    if (!row) throw new Error("no row");
    return Object.assign(row, data);
  },
  updateMany: async ({ data }: { data: Partial<Row> }) => {
    const active = mockWindows.filter(
      (w) => w.organizationId === null && w.phase !== "OFF",
    );
    for (const row of active) Object.assign(row, { phase: data.phase });
    return { count: active.length };
  },
  create: async ({ data }: { data: Partial<Row> }) => {
    const row: Row = {
      id: `w${mockWindows.length + 1}`,
      phase: "OFF",
      organizationId: null,
      reason: null,
      estimatedEnd: null,
      bypassSecret: null,
      betterstackIncidentId: null,
      offlineActivatedAt: null,
      ...data,
    };
    mockWindows.push(row);
    return row;
  },
};

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    maintenanceWindow: mockWindowModel,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        maintenanceWindow: mockWindowModel,
        $executeRaw: async () => 0,
        // The database clock, in milliseconds, as text.
        $queryRaw: async () => [{ revision: String(Date.now()) }],
      }),
  },
}));

jest.mock("../../lib/redis", () => ({
  __esModule: true,
  maintenanceRedis: {
    get: async (key: string) => {
      mockRedisCall("get");
      return mockStore.get(key) ?? null;
    },
    set: async (key: string, value: string) => {
      mockRedisCall("set");
      mockStore.set(key, String(value));
      return "OK";
    },
    mget: async (...keys: string[]) => {
      mockRedisCall("mget");
      return keys.map((key) => mockStore.get(key) ?? null);
    },
    mset: async (values: Record<string, string>) => {
      mockRedisCall("mset");
      return mockMirrorWrite(() => {
        for (const [key, value] of Object.entries(values))
          mockStore.set(key, String(value));
        return "OK";
      });
    },
    // The guarded publish script: apply phase, config and revision only above the stored revision.
    eval: async (script: string, keys: string[], args: string[]) => {
      mockRedisCall("eval");
      if (!script.includes("-- maintenance-mirror-publish"))
        throw new Error("unexpected script");
      return mockMirrorWrite(() => {
        if (Number(args[2]) <= Number(mockStore.get(keys[2]) ?? "0")) return 0;
        keys.forEach((key, i) => mockStore.set(key, args[i]));
        return 1;
      });
    },
  },
}));

jest.mock("../../lib/backoffice/ops-action-log", () => ({
  recordOpsAction: async () => undefined,
}));
jest.mock("../../lib/production-state", () => ({
  mayWriteProductionState: () => true,
}));
jest.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: jest.fn(),
}));

function loadEdge(): Edge {
  let mod: Edge | undefined;
  jest.isolateModules(() => {
    mod = jest.requireActual<Edge>("../../lib/maintenance-edge");
  });
  if (!mod) throw new Error("edge module did not load");
  return mod;
}

/** One Node instance: its own module memory, sharing only Postgres and Redis. */
function loadNode(): { cron: Cron; maintenance: Maintenance } {
  let cron: Cron | undefined;
  let maintenance: Maintenance | undefined;
  jest.isolateModules(() => {
    cron = jest.requireActual<Cron>("../../lib/maintenance-cron");
    maintenance = jest.requireActual<Maintenance>("../../lib/maintenance");
  });
  if (!cron || !maintenance) throw new Error("node modules did not load");
  return { cron, maintenance };
}

function edgeFetch(input: string | URL | Request): Response {
  mockCommands.push("edge");
  if (mockRedisDown.value) throw new Error("upstash unreachable");
  const [command, ...keys] = String(input)
    .slice(REDIS_URL.length)
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  const result =
    command === "mget"
      ? keys.map((key) => mockStore.get(key) ?? null)
      : (mockStore.get(keys[0]) ?? null);
  return new Response(JSON.stringify({ result }), { status: 200 });
}

const actor = { userId: "admin_1", role: "ADMIN" } as const;
const env = { ...process.env };
const T0 = 10_000_000;
let nowMs = T0;

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
  process.env.UPSTASH_REDIS_REST_TOKEN = "token";
  mockStore.clear();
  mockStore.set(PHASE_KEY, "OFF");
  mockWindows.length = 0;
  mockCommands.length = 0;
  mockRedisDown.value = false;
  mockDbDown.value = false;
  mockHold.gate = null;
  mockHold.landed = null;
  mockWriteError.value = null;
  nowMs = T0;
  jest.spyOn(Date, "now").mockImplementation(() => nowMs);
  jest
    .spyOn(global, "fetch")
    .mockImplementation(async (input) => edgeFetch(input as string));
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...env };
});

async function phasesAt(
  at: number,
  edges: Edge[],
  nodes: { cron: Cron }[],
): Promise<string[]> {
  nowMs = at;
  const out: string[] = [];
  for (const edge of edges) {
    const state = await edge.getMaintenanceState();
    out.push(state.unreadable ? `${state.phase}?` : state.phase);
  }
  for (const node of nodes)
    out.push(String(await node.cron.readMaintenancePhase("test")));
  return out;
}

it("an OFFLINE publish reaches every instance within one cache period", async () => {
  const edges = [loadEdge(), loadEdge()];
  const nodes = [loadNode(), loadNode()];
  const writer = loadNode();

  // Each instance read OFF just before the publish: the worst case for its cache.
  await phasesAt(T0 - 9_000, [edges[1]], [nodes[1]]);
  await phasesAt(T0 - 1, [edges[0]], [nodes[0]]);

  nowMs = T0;
  await writer.maintenance.setMaintenanceState("OFFLINE", {
    actor,
    reason: "Database upgrade",
  });

  expect(await phasesAt(T0 + BOUND_MS, edges, nodes)).toEqual([
    "OFFLINE",
    "OFFLINE",
    "OFFLINE",
    "OFFLINE",
  ]);
});

it("lifting maintenance converges within the same period", async () => {
  const edges = [loadEdge(), loadEdge()];
  const nodes = [loadNode(), loadNode()];
  const writer = loadNode();
  await writer.maintenance.setMaintenanceState("OFFLINE", {
    actor,
    reason: "Database upgrade",
  });
  const t1 = T0 + 60_000;
  expect(await phasesAt(t1 - 1, edges, nodes)).toEqual([
    "OFFLINE",
    "OFFLINE",
    "OFFLINE",
    "OFFLINE",
  ]);

  nowMs = t1;
  await writer.maintenance.setMaintenanceState("OFF", {
    actor,
    auditReason: "Upgrade finished",
  });

  expect(await phasesAt(t1 + BOUND_MS, edges, nodes)).toEqual([
    "OFF",
    "OFF",
    "OFF",
    "OFF",
  ]);
});

it("a Redis outage during the publish still converges through Postgres", async () => {
  const edges = [loadEdge(), loadEdge()];
  const nodes = [loadNode(), loadNode()];
  const writer = loadNode();
  await phasesAt(T0 - 1, edges, nodes);

  nowMs = T0;
  mockRedisDown.value = true;
  await expect(
    writer.maintenance.setMaintenanceState("OFFLINE", {
      actor,
      reason: "Database upgrade",
    }),
  ).rejects.toThrow();
  expect(mockActive()?.phase).toBe("OFFLINE");

  // Node gates read the committed window; the edge cannot, so it marks the state
  // unreadable, which keeps the money and booking writes closed.
  expect(await phasesAt(T0 + BOUND_MS, edges, nodes)).toEqual([
    "OFF?",
    "OFF?",
    "OFFLINE",
    "OFFLINE",
  ]);

  // Redis comes back still holding OFF. The next Node read rewrites it.
  mockRedisDown.value = false;
  expect(mockStore.get(PHASE_KEY)).toBe("OFF");
  const t2 = T0 + 2 * BOUND_MS;
  expect(await phasesAt(t2, [], [nodes[0]])).toEqual(["OFFLINE"]);
  expect(mockStore.get(PHASE_KEY)).toBe("OFFLINE");
  expect(await phasesAt(t2 + BOUND_MS, edges, nodes)).toEqual([
    "OFFLINE",
    "OFFLINE",
    "OFFLINE",
    "OFFLINE",
  ]);
});

it("publishes phase and configuration together, and the edge reads them in one command", async () => {
  const edge = loadEdge();
  const writer = loadNode();

  await writer.maintenance.setMaintenanceState("DEGRADED", {
    actor,
    reason: "Payments provider upgrade",
  });
  expect(
    mockCommands.filter((c) => c === "mset" || c === "set" || c === "eval"),
  ).toEqual(["eval"]);

  mockCommands.length = 0;
  await expect(edge.getMaintenanceState()).resolves.toMatchObject({
    phase: "DEGRADED",
    reason: "Payments provider upgrade",
  });
  expect(mockCommands).toEqual(["edge"]);
});

it("a mirror write aborted at its deadline that lands late cannot replace a newer publish", async () => {
  const edge = loadEdge();
  const writer = loadNode();
  let release: () => void = () => undefined;
  mockHold.gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  nowMs = T0;
  await expect(
    writer.maintenance.setMaintenanceState("DEGRADED", {
      actor,
      reason: "Payments provider upgrade",
    }),
  ).rejects.toThrow();

  nowMs = T0 + 5_000;
  await writer.maintenance.setMaintenanceState("OFFLINE", {
    actor,
    reason: "Database upgrade",
  });
  release();
  await mockHold.landed;

  expect(mockStore.get(PHASE_KEY)).toBe("OFFLINE");
  expect(await phasesAt(T0 + 5_000 + BOUND_MS, [edge], [])).toEqual([
    "OFFLINE",
  ]);
});

it("a failed mirror write never reports the bypass secret", async () => {
  const writer = loadNode();
  // Upstash echoes the failed command, config and its bypass secret included.
  mockWriteError.value = Object.assign(
    new Error("ERR, command was: bypass-secret-123"),
    { name: "UpstashError" },
  );

  const error = await writer.maintenance
    .setMaintenanceState("OFFLINE", {
      actor,
      reason: "Database upgrade",
      bypassSecret: "bypass-secret-123",
    })
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(String((error as Error).message)).not.toContain("bypass-secret-123");
});

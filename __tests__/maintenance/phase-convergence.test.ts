/**
 * @vitest-environment node
 */

// Invariant: once the Postgres window changes, every instance enforces it within one
// 15-second cache period; a Redis mirror left stale by a failed publish is rewritten
// by the next Node phase read, and the edge follows it within one more period.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as EdgeModule from "@/lib/maintenance-edge";
import type * as CronModule from "@/lib/maintenance-cron";
import type * as MaintenanceModule from "@/lib/maintenance";
import type * as GateModule from "@/lib/maintenance-money-gate";

type Edge = typeof EdgeModule;
type Cron = typeof CronModule;
type Maintenance = typeof MaintenanceModule;

const BOUND_MS = 15_000;
const REDIS_URL = "https://redis.example";
const PHASE_KEY = "maintenance:phase";

const mockStore = vi.hoisted(() => new Map<string, string>());
const mockRedisDown = { value: false };
const mockDbDown = vi.hoisted(() => ({ value: false }));
const mockCommands: string[] = [];
// A held mirror write is aborted for its caller at once, but Upstash applies it when the test releases it.
const mockHold: { gate: Promise<void> | null; landed: Promise<void> | null } = {
  gate: null,
  landed: null,
};
const mockWriteError = vi.hoisted(() => ({ value: null as Error | null }));
// Fails only the mirror publish script, after the transition has committed.
const mockPublishError = { value: null as Error | null };
const mockAudit: { action: string; after: unknown }[] = vi.hoisted(() => []);
// One-shot hooks: a transition that commits while a reader is between its two reads.
const mockOnWindowRead = vi.hoisted(() => ({
  value: null as null | (() => Promise<void>),
}));
const mockMirrorReadGate = vi.hoisted(() => ({
  value: null as Promise<void> | null,
}));
const mockOnPublish = vi.hoisted(() => ({
  value: null as null | (() => void | Promise<void>),
}));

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
const mockWindows: Row[] = vi.hoisted(() => []);

function mockActive(): Row | null {
  return (
    [...mockWindows]
      .reverse()
      .find((w) => w.organizationId === null && w.phase !== "OFF") ?? null
  );
}

async function mockMirrorWrite<T>(apply: () => T): Promise<T> {
  if (mockWriteError.value) throw mockWriteError.value;
  if (mockPublishError.value) throw mockPublishError.value;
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

const mockAuditModel = vi.hoisted(() => ({
  findMany: async ({ where }: { where: { action?: string } }) =>
    mockAudit
      .filter((row) => !where.action || row.action === where.action)
      .map((row) => ({ after: row.after })),
}));

const mockWindowModel = await vi.hoisted(async () => ({
  findFirst: async () => {
    if (mockDbDown.value) throw new Error("connection refused");
    const active = mockActive();
    const snapshot = active ? { ...active } : null;
    const hook = mockOnWindowRead.value;
    mockOnWindowRead.value = null;
    if (hook) await hook();
    return snapshot;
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
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    maintenanceWindow: mockWindowModel,
    opsActionLog: mockAuditModel,
    // Rolls back on a throw, as Postgres does.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const windows = mockWindows.map((row) => ({ ...row }));
      const audit = [...mockAudit];
      try {
        return await fn({
          maintenanceWindow: mockWindowModel,
          opsActionLog: mockAuditModel,
          $executeRaw: async () => 0,
        });
      } catch (error) {
        mockWindows.splice(0, mockWindows.length, ...windows);
        mockAudit.splice(0, mockAudit.length, ...audit);
        throw error;
      }
    },
  },
}));

vi.mock("../../lib/redis", () => ({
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
      const gate = mockMirrorReadGate.value;
      mockMirrorReadGate.value = null;
      if (gate) await gate;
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
    // The two scripts: the intent raises the stored intent; the publish applies phase,
    // config and revision unless the stored revision is higher.
    eval: async (script: string, keys: string[], args: string[]) => {
      if (script.includes("-- maintenance-intent")) {
        mockRedisCall("intent");
        if (mockWriteError.value) throw mockWriteError.value;
        if (Number(args[0]) > Number(mockStore.get(keys[0]) ?? "0"))
          mockStore.set(keys[0], args[0]);
        return 1;
      }
      mockRedisCall("publish");
      if (!script.includes("-- maintenance-mirror-publish"))
        throw new Error("unexpected script");
      const onPublish = mockOnPublish.value;
      mockOnPublish.value = null;
      await onPublish?.();
      return mockMirrorWrite(() => {
        if (Number(args[2]) < Number(mockStore.get(keys[2]) ?? "0")) return 0;
        keys.slice(0, 3).forEach((key, i) => mockStore.set(key, args[i]));
        return Number(mockStore.get(keys[3]) ?? "0") > Number(args[2]) ? 2 : 1;
      });
    },
  },
}));

vi.mock("../../lib/backoffice/ops-action-log", () => ({
  recordOpsAction: async (
    _tx: unknown,
    input: { action: string; after: unknown },
  ) => {
    mockAudit.push({ action: input.action, after: input.after });
  },
}));
vi.mock("../../lib/production-state", () => ({
  mayWriteProductionState: () => true,
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));

async function loadEdge(): Promise<Edge> {
  let mod: Edge | undefined;
  vi.resetModules();
  await (async () => {
    mod = await vi.importActual<Edge>("../../lib/maintenance-edge");
  })();
  if (!mod) throw new Error("edge module did not load");
  return mod;
}

/** One Node instance: its own module memory, sharing only Postgres and Redis. */
async function loadNode(): Promise<{ cron: Cron; maintenance: Maintenance }> {
  let cron: Cron | undefined;
  let maintenance: Maintenance | undefined;
  vi.resetModules();
  await (async () => {
    cron = await vi.importActual<Cron>("../../lib/maintenance-cron");
    maintenance = await vi.importActual<Maintenance>("../../lib/maintenance");
  })();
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
  mockPublishError.value = null;
  mockAudit.length = 0;
  mockOnWindowRead.value = null;
  mockMirrorReadGate.value = null;
  mockOnPublish.value = null;
  nowMs = T0;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  vi.spyOn(global, "fetch").mockImplementation(async (input) =>
    edgeFetch(input as string),
  );
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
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
  const edges = [await loadEdge(), await loadEdge()];
  const nodes = [await loadNode(), await loadNode()];
  const writer = await loadNode();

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
  const edges = [await loadEdge(), await loadEdge()];
  const nodes = [await loadNode(), await loadNode()];
  const writer = await loadNode();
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

it("a Redis outage when the operator publishes refuses the transition, so window and mirror never disagree", async () => {
  const edges = [await loadEdge(), await loadEdge()];
  const nodes = [await loadNode(), await loadNode()];
  const writer = await loadNode();
  await phasesAt(T0 - 1, edges, nodes);

  nowMs = T0;
  mockRedisDown.value = true;
  await expect(
    writer.maintenance.setMaintenanceState("OFFLINE", {
      actor,
      reason: "Database upgrade",
    }),
  ).rejects.toThrow();
  expect(mockActive()).toBeNull();

  // Jobs follow the unchanged window. The edge follows its last confirmed read for a minute, then
  // marks the state unreadable, which closes the money and booking writes until Redis answers.
  expect(await phasesAt(T0 + BOUND_MS, edges, nodes)).toEqual([
    "OFF",
    "OFF",
    "OFF",
    "OFF",
  ]);
  expect(await phasesAt(T0 + 60_000, edges, nodes)).toEqual([
    "OFF?",
    "OFF?",
    "OFF",
    "OFF",
  ]);
  mockRedisDown.value = false;
  expect(await phasesAt(T0 + 60_000 + BOUND_MS, edges, nodes)).toEqual([
    "OFF",
    "OFF",
    "OFF",
    "OFF",
  ]);
});

it("a mirror write that fails after the commit keeps money and booking writes closed at the edge until a confirmed publish, with edge traffic alone", async () => {
  const edges = [await loadEdge(), await loadEdge()];
  const writer = await loadNode();
  await phasesAt(T0 - 1, edges, []);

  nowMs = T0;
  mockPublishError.value = new Error("upstash unreachable");
  await expect(
    writer.maintenance.setMaintenanceState("OFFLINE", {
      actor,
      reason: "Database upgrade",
    }),
  ).rejects.toThrow();
  expect(mockActive()?.phase).toBe("OFFLINE");
  mockPublishError.value = null;

  // Redis answers again but still holds OFF. No Node reader runs; the edge must not
  // treat that OFF as current, so the covered writes stay closed however long it waits.
  for (const after of [BOUND_MS, 45_000, 10 * 60_000])
    expect(await phasesAt(T0 + after, edges, [])).toEqual(["OFF?", "OFF?"]);

  // The operator's retry is the exit: once it publishes, the edge enforces OFFLINE.
  const t1 = T0 + 10 * 60_000 + 1;
  nowMs = t1;
  await writer.maintenance.setMaintenanceState("OFFLINE", {
    actor,
    reason: "Database upgrade",
  });
  expect(await phasesAt(t1 + BOUND_MS, edges, [])).toEqual([
    "OFFLINE",
    "OFFLINE",
  ]);
});

it("revisions strictly increase when the clock repeats or goes backward", async () => {
  const writer = await loadNode();
  for (const second of [T0, T0 - 5_000]) {
    nowMs = T0;
    await writer.maintenance.setMaintenanceState("DEGRADED", {
      actor,
      reason: "Payments provider upgrade",
    });
    nowMs = second;
    await writer.maintenance.setMaintenanceState("OFFLINE", {
      actor,
      reason: "Database upgrade",
    });
    expect(mockStore.get(PHASE_KEY)).toBe("OFFLINE");
    nowMs = T0;
    await writer.maintenance.setMaintenanceState("OFF", {
      actor,
      auditReason: "Upgrade finished",
    });
    expect(mockStore.get(PHASE_KEY)).toBe("OFF");
  }
});

it("publishes phase and configuration together, and the edge reads them in one command", async () => {
  const edge = await loadEdge();
  const writer = await loadNode();

  await writer.maintenance.setMaintenanceState("DEGRADED", {
    actor,
    reason: "Payments provider upgrade",
  });
  expect(
    mockCommands.filter((c) =>
      ["mset", "set", "intent", "publish"].includes(c),
    ),
  ).toEqual(["intent", "publish"]);

  mockCommands.length = 0;
  await expect(edge.getMaintenanceState()).resolves.toMatchObject({
    phase: "DEGRADED",
    reason: "Payments provider upgrade",
  });
  expect(mockCommands).toEqual(["edge"]);
});

it("a mirror write aborted at its deadline that lands late cannot replace a newer publish", async () => {
  const edge = await loadEdge();
  const writer = await loadNode();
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
  const writer = await loadNode();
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

it("a Node read restores a mirror key that went missing, at the same revision", async () => {
  const edge = await loadEdge();
  const node = await loadNode();
  const writer = await loadNode();
  await writer.maintenance.setMaintenanceState("OFFLINE", {
    actor,
    reason: "Database upgrade",
  });
  mockStore.delete(PHASE_KEY);

  expect(await phasesAt(T0 + BOUND_MS, [], [node])).toEqual(["OFFLINE"]);
  expect(mockStore.get(PHASE_KEY)).toBe("OFFLINE");
  expect(await phasesAt(T0 + 2 * BOUND_MS, [edge], [])).toEqual(["OFFLINE"]);
});

it("a transition after audit retention removed every revisioned row still publishes above the mirror's revision", async () => {
  const edge = await loadEdge();
  const writer = await loadNode();
  // The audit rows that carried revisions 1-7 aged out; Redis still holds what revision 7 published.
  mockStore.set("maintenance:revision", "7");
  mockStore.set("maintenance:intent", "7");

  await writer.maintenance.setMaintenanceState("OFFLINE", {
    actor,
    reason: "Database upgrade",
  });

  expect(mockStore.get(PHASE_KEY)).toBe("OFFLINE");
  expect(Number(mockStore.get("maintenance:revision"))).toBeGreaterThan(7);
  expect(await phasesAt(T0 + BOUND_MS, [edge], [])).toEqual(["OFFLINE"]);
});

it("a publish Redis refuses as older than its stored revision fails the transition, which stays committed", async () => {
  const writer = await loadNode();
  // Something raised the stored revision between the commit and the publish.
  mockOnPublish.value = () => {
    mockStore.set("maintenance:revision", "99");
  };

  const error = await writer.maintenance
    .setMaintenanceState("OFFLINE", { actor, reason: "Database upgrade" })
    .catch((e: unknown) => e);

  expect(error).toBeInstanceOf(writer.maintenance.MaintenancePublishError);
  expect(mockActive()?.phase).toBe("OFFLINE");
  expect(mockStore.get(PHASE_KEY)).toBe("OFF");
});

it("the money gate answers from the snapshot its mirror repair published, not an older window read", async () => {
  const writer = await loadNode();
  let gate: typeof GateModule | undefined;
  vi.resetModules();
  await (async () => {
    gate = await vi.importActual<typeof GateModule>(
      "../../lib/maintenance-money-gate",
    );
  })();
  if (!gate) throw new Error("money gate did not load");
  // The gate's window read sees OFF; OFFLINE commits and publishes before its mirror read.
  let mirrorReadMayRun: () => void = () => undefined;
  mockMirrorReadGate.value = new Promise<void>((resolve) => {
    mirrorReadMayRun = resolve;
  });
  mockOnWindowRead.value = async () => {
    await writer.maintenance.setMaintenanceState("OFFLINE", {
      actor,
      reason: "Database upgrade",
    });
    mirrorReadMayRun();
  };

  await expect(
    gate.moneyEffectRefusal("support-removal-overturn"),
  ).resolves.toMatchObject({ code: "MAINTENANCE", phase: "OFFLINE" });
});

it("ending a window Postgres already shows ended republishes OFF above the revision and intent Redis holds", async () => {
  const edge = await loadEdge();
  const writer = await loadNode();
  // A restore dropped the OFFLINE window and its audit rows; Redis still holds what they published,
  // and an intent from a transition whose commit then failed.
  mockStore.set(PHASE_KEY, "OFFLINE");
  mockStore.set("maintenance:revision", "9");
  mockStore.set("maintenance:intent", "10");

  await writer.maintenance.setMaintenanceState("OFF", {
    actor,
    auditReason: "Recovery verified",
  });

  expect(mockStore.get(PHASE_KEY)).toBe("OFF");
  expect(await phasesAt(T0 + BOUND_MS, [edge], [])).toEqual(["OFF"]);
});

it("a repair that publishes after a newer transition recorded its intent does not let the money gate through", async () => {
  const writer = await loadNode();
  let gate: typeof GateModule | undefined;
  vi.resetModules();
  await (async () => {
    gate = await vi.importActual<typeof GateModule>(
      "../../lib/maintenance-money-gate",
    );
  })();
  if (!gate) throw new Error("money gate did not load");
  // Revision 5 published OFF, but its phase key went missing, so the gate's read repairs it.
  mockAudit.push({
    action: "maintenance.transition",
    after: { phase: "OFF", revision: 5 },
  });
  mockStore.delete(PHASE_KEY);
  mockStore.set("maintenance:revision", "5");
  mockStore.set("maintenance:intent", "5");
  // Between the repair's snapshot (OFF, revision 5) and its script, OFFLINE records intent 6
  // and commits, and its own publish fails.
  mockOnPublish.value = async () => {
    mockPublishError.value = new Error("upstash unreachable");
    await writer.maintenance
      .setMaintenanceState("OFFLINE", { actor, reason: "Database upgrade" })
      .catch(() => undefined);
    mockPublishError.value = null;
  };

  await expect(
    gate.moneyEffectRefusal("support-removal-overturn"),
  ).resolves.not.toBeNull();
  expect(mockActive()?.phase).toBe("OFFLINE");
  expect(mockStore.get("maintenance:intent")).toBe("6");
});

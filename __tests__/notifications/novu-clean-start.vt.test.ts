// @vitest-environment node

/**
 * A clean start through the sync's `--retire` list: a named id is deleted, and
 * created again when the code still wants it. Novu is an in-memory double.
 */

// The templates reach prisma for recipient timezones; nothing here does.
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { beforeEach, expect, it, vi } from "vitest";
import { Novu } from "@novu/api";
import { HTTPClient } from "@novu/api/lib/http";
import type { CreateWorkflowDto } from "@novu/api/models/components";
import { NovuError } from "@novu/api/models/errors";
import { FAMILIES, toFamilyDto } from "@/lib/novu/templates";
import {
  planNotes,
  planSync,
  unnamedRetirements,
  writePlan,
} from "@/scripts/novu/sync-workflows";

const FAMILY_IDS: string[] = FAMILIES.map((f) => f.id);
const PROBE = ["create sync-plan-probe", "delete sync-plan-probe"];

const novuError = (statusCode: number, body = "") =>
  Object.assign(Object.create(NovuError.prototype), { statusCode, body });

/** Novu's answer to a create over the plan's workflow limit. */
const refusal = (currentCount: number, limit: number) =>
  JSON.stringify({
    error: "Payment Required",
    currentCount,
    limit,
    message: `You have reached the maximum number of workflows included in your plan (${limit}). Upgrade your plan to add more.`,
  });

/** A live workflow as Novu answers it for the document `dto`. */
const liveOf = (dto: CreateWorkflowDto) => ({
  ...dto,
  origin: "novu-cloud",
  preferences: {
    user: dto.preferences?.user,
    default: dto.preferences?.user,
  },
  steps: dto.steps.map((s) => ({ ...s, id: "step-1", stepId: "in-app" })),
});

/** `stale` ids are still served by reads; `limit` is the plan's workflow limit. */
function fakeNovu(ids: string[], { stale = [] as string[], limit = 20 } = {}) {
  const stored = (id: string) => {
    const family = FAMILIES.find((f) => f.id === id);
    return family
      ? liveOf(toFamilyDto(family))
      : { workflowId: id, name: id, origin: "novu-cloud", steps: [] };
  };
  const live = new Map(ids.map((id) => [id, stored(id)]));
  const served = () => [
    ...live.values(),
    ...stale.filter((id) => !live.has(id)).map(stored),
  ];
  const state = { calls: [] as string[], failCreate: "", refuseAllBut: "" };
  const workflows = {
    get: async (id: string) => {
      const found = served().find((w) => w.workflowId === id);
      if (!found) throw novuError(404);
      return { result: found };
    },
    list: async () => ({
      result: { workflows: served(), totalCount: served().length },
    }),
    create: async (dto: CreateWorkflowDto) => {
      const id = dto.workflowId;
      if (id === state.failCreate) throw new Error("boom");
      if (live.has(id)) throw new Error("already exists");
      const lowered = state.refuseAllBut && id !== state.refuseAllBut;
      if (lowered || live.size >= limit) {
        throw novuError(402, refusal(live.size, limit));
      }
      live.set(id, liveOf(dto));
      state.calls.push(`create ${id}`);
    },
    delete: async (id: string) => {
      if (!live.delete(id)) throw novuError(404);
      state.calls.push(`delete ${id}`);
    },
    update: async () => {
      throw new Error("nothing should be updated");
    },
  };
  return {
    novu: { workflows } as unknown as Parameters<typeof planSync>[0],
    state,
    ids: () => [...live.keys()].sort(),
  };
}

async function run(fake: ReturnType<typeof fakeNovu>, named: string[]) {
  const items = await planSync(fake.novu, { named: named.join(",") });
  const plans = items.map(({ p }) => p);
  expect(unnamedRetirements(plans, named.join(","))).toEqual([]);
  await writePlan(fake.novu, items);
  return plans;
}

const stopped = (live: number, limit: number, outcome: string) =>
  `Stopped: the plan allows ${limit} workflows, ${live} are live, ${outcome}. Check Billing in Novu (Settings, Billing).`;

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const beforeTheRename = [
  ...FAMILY_IDS.filter((id) => id !== "mentorship"),
  "subscription",
];
const withoutAppointment = FAMILY_IDS.filter((id) => id !== "appointment");

it("plans the old subscription workflow as a retirement the run must name", async () => {
  const fake = fakeNovu([...beforeTheRename, "onboarding-demo"]);
  const plans = (await planSync(fake.novu, { named: "" })).map(({ p }) => p);

  expect(unnamedRetirements(plans, "")).toEqual(["subscription"]);
  expect(plans.filter((p) => p.action === "foreign")).toEqual([
    { action: "foreign", id: "onboarding-demo" },
  ]);
});

it("starts clean: a new id first, then what the code lacks, then the pairs", async () => {
  const start = [...beforeTheRename, "onboarding-demo", "org-created"];
  const fake = fakeNovu(start);
  const plans = await run(fake, [...start, "mentorship"]);

  expect(fake.ids()).toEqual([...FAMILY_IDS].sort());
  const { calls } = fake.state;
  expect(calls[0]).toBe("create mentorship");
  expect(calls.slice(1, 4).sort()).toEqual([
    "delete onboarding-demo",
    "delete org-created",
    "delete subscription",
  ]);
  expect(calls).not.toContain(PROBE[0]);
  // Each wanted id is created straight after its own delete.
  const deletedAt = calls.indexOf("delete payment");
  expect(calls[deletedAt + 1]).toBe("create payment");
  expect(planNotes(plans)).toContain(
    "retire: payment is deleted from Novu with its history, then created again.",
  );
});

it("creates a missing family first", async () => {
  const fake = fakeNovu(withoutAppointment);
  await run(fake, FAMILY_IDS);

  expect(fake.state.calls[0]).toBe("create appointment");
});

it("deletes nothing when the plan refuses the first new id", async () => {
  const fake = fakeNovu(withoutAppointment, { limit: 5 });

  await expect(run(fake, FAMILY_IDS)).rejects.toThrow(
    stopped(15, 5, "nothing was deleted"),
  );
  expect(fake.state.calls).toEqual([]);
});

it("proves a create with a throwaway workflow when there is no new id", async () => {
  const over = fakeNovu(FAMILY_IDS, { limit: 5 });
  await expect(run(over, FAMILY_IDS)).rejects.toThrow(
    stopped(16, 5, "nothing was deleted"),
  );
  expect(over.state.calls).toEqual([]);

  const room = fakeNovu(FAMILY_IDS);
  await run(room, ["payment"]);
  expect(room.state.calls).toEqual([
    ...PROBE,
    "delete payment",
    "create payment",
  ]);
});

it("removes a throwaway left by a run that died", async () => {
  const fake = fakeNovu([...FAMILY_IDS, "sync-plan-probe"]);
  await run(fake, ["payment"]);

  expect(fake.ids()).toEqual([...FAMILY_IDS].sort());
});

it("deletes nothing on a full environment, where no create can be proved", async () => {
  const full = [...beforeTheRename, "a", "b", "c", "d"];
  const fake = fakeNovu(full);

  await expect(run(fake, [...full, "mentorship"])).rejects.toThrow(
    stopped(20, 20, "nothing was deleted"),
  );
  expect(fake.state.calls).toEqual([]);
});

it("names what was already deleted when a later new id is refused", async () => {
  const fake = fakeNovu(["subscription"], { limit: 2 });

  await expect(run(fake, ["subscription"])).rejects.toThrow(
    stopped(2, 2, "deleted in this run: subscription"),
  );
});

it("needs no proof for a run that creates nothing", async () => {
  const fake = fakeNovu([...FAMILY_IDS, "onboarding-demo"], { limit: 5 });
  await run(fake, ["onboarding-demo"]);

  expect(fake.state.calls).toEqual(["delete onboarding-demo"]);
});

it("names the missing workflow when its create fails, and is safe to start again", async () => {
  const fake = fakeNovu(FAMILY_IDS);
  fake.state.failCreate = "payment";
  await expect(run(fake, FAMILY_IDS)).rejects.toThrow(
    "payment was deleted and its create failed, so it is missing from Novu: boom",
  );
  expect(fake.ids()).not.toContain("payment");

  const again = fakeNovu(fake.ids());
  await run(again, FAMILY_IDS);
  expect(again.state.calls[0]).toBe("create payment");
  expect(again.ids()).toEqual([...FAMILY_IDS].sort());
});

it("names the missing workflow when the plan refuses it after its delete", async () => {
  // The limit drops between the proof and the pair.
  const fake = fakeNovu(FAMILY_IDS);
  fake.state.refuseAllBut = "sync-plan-probe";

  await expect(run(fake, ["payment"])).rejects.toThrow(
    stopped(15, 20, "payment is deleted and not created again"),
  );
});

it("goes on when a stale read still shows a deleted workflow", async () => {
  const fake = fakeNovu(
    FAMILY_IDS.filter((id) => id !== "payment"),
    { stale: ["payment", "subscription"] },
  );
  await run(fake, ["payment", "subscription"]);

  expect(fake.state.calls).toEqual([...PROBE, "create payment"]);
});

it("reads the limit from the SDK's own error", async () => {
  const fetcher = async () =>
    new Response(refusal(15, 5), {
      status: 402,
      headers: { "content-type": "application/json" },
    });
  const novu = new Novu({
    secretKey: "test",
    httpClient: new HTTPClient({ fetcher }),
  });

  await expect(
    writePlan(novu, [
      {
        p: { action: "create", id: "appointment" },
        want: toFamilyDto(FAMILIES[0]!),
      },
    ]),
  ).rejects.toThrow(stopped(15, 5, "nothing was deleted"));
});

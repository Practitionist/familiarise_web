// @vitest-environment node

/**
 * A clean start through the sync's `--retire` list: a named id is deleted, and
 * created again when the code still wants it. Novu is an in-memory double.
 */

// The templates reach prisma for recipient timezones; nothing here does.
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { beforeEach, expect, it, vi } from "vitest";
import type { CreateWorkflowDto } from "@novu/api/models/components";
import { NovuError } from "@novu/api/models/errors";
import { FAMILIES, toFamilyDto } from "@/lib/novu/templates";
import {
  planNotes,
  planSync,
  unnamedRetirements,
  writePlan,
} from "@/scripts/novu/sync-workflows";

const CAP = 20;
const FAMILY_IDS: string[] = FAMILIES.map((f) => f.id);
const LEGACY = ["payment-success", "trial-refunded", "org-created"];

const notFound = () =>
  Object.assign(Object.create(NovuError.prototype), { statusCode: 404 });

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

/** `stale` ids are still served by reads, `staleGet` ids by the single read only. */
function fakeNovu(
  ids: string[],
  { stale = [] as string[], staleGet = [] as string[] } = {},
) {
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
  const state = { calls: [] as string[], peak: live.size, failCreate: "" };
  const workflows = {
    get: async (id: string) => {
      const found =
        served().find((w) => w.workflowId === id) ??
        (staleGet.includes(id) && !live.has(id) ? stored(id) : undefined);
      if (!found) throw notFound();
      return { result: found };
    },
    list: async () => ({
      result: { workflows: served(), totalCount: served().length },
    }),
    create: async (dto: CreateWorkflowDto) => {
      if (dto.workflowId === state.failCreate) throw new Error("boom");
      if (live.has(dto.workflowId)) throw new Error("already exists");
      if (live.size >= CAP) throw new Error("over the cap");
      live.set(dto.workflowId, liveOf(dto));
      state.peak = Math.max(state.peak, live.size);
      state.calls.push(`create ${dto.workflowId}`);
    },
    delete: async (id: string) => {
      if (!live.delete(id)) throw notFound();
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

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const beforeTheRename = [
  ...FAMILY_IDS.filter((id) => id !== "mentorship"),
  "subscription",
];

it("plans the old subscription workflow as a retirement the run must name", async () => {
  const fake = fakeNovu([...beforeTheRename, "onboarding-demo"]);
  const plans = (await planSync(fake.novu, { named: "" })).map(({ p }) => p);

  expect(unnamedRetirements(plans, "")).toEqual(["subscription"]);
  expect(plans.filter((p) => p.action === "foreign")).toEqual([
    { action: "foreign", id: "onboarding-demo" },
  ]);
});

it("starts clean on a full environment without passing the cap", async () => {
  const start = [...beforeTheRename, "onboarding-demo", ...LEGACY];
  expect(start).toHaveLength(CAP);
  const fake = fakeNovu(start);
  const plans = await run(fake, [...start, "mentorship"]);

  expect(fake.ids()).toEqual([...FAMILY_IDS].sort());
  expect(fake.state.peak).toBeLessThanOrEqual(CAP);
  expect(fake.state.calls.filter((c) => c.startsWith("delete "))).toHaveLength(
    CAP,
  );
  // Each wanted id is created straight after its own delete.
  const { calls } = fake.state;
  const deletedAt = calls.indexOf("delete payment");
  expect(calls[deletedAt + 1]).toBe("create payment");
  expect(planNotes(plans)).toContain(
    "retire: payment is deleted from Novu with its history, then created again.",
  );
});

it("deletes nothing the run did not name", async () => {
  const fake = fakeNovu([...FAMILY_IDS, "onboarding-demo"]);
  await run(fake, ["payment"]);

  expect(fake.state.calls).toEqual(["delete payment", "create payment"]);
});

it("is safe to start again after it died between a delete and its create", async () => {
  const fake = fakeNovu(FAMILY_IDS);
  fake.state.failCreate = "payment";
  await expect(run(fake, FAMILY_IDS)).rejects.toThrow("boom");
  expect(fake.ids()).not.toContain("payment");

  const again = fakeNovu(fake.ids());
  await run(again, FAMILY_IDS);
  expect(again.ids()).toEqual([...FAMILY_IDS].sort());
});

it("goes on when a stale read still shows a deleted workflow", async () => {
  const fake = fakeNovu(
    FAMILY_IDS.filter((id) => id !== "payment"),
    { stale: ["payment", "subscription"] },
  );
  await run(fake, ["payment", "subscription"]);

  expect(fake.state.calls).toEqual(["create payment"]);
});

it("never makes room for one family by deleting another it has to create again", async () => {
  const strangers = ["a", "b", "c", "d", "e"];
  const fake = fakeNovu([
    ...FAMILY_IDS.filter((id) => id !== "mentorship"),
    ...strangers,
  ]);

  await expect(run(fake, ["account"])).rejects.toThrow("over the cap");
  expect(fake.state.calls).toEqual([]);
});

it("does not count a delete that found nothing as a freed slot", async () => {
  const fake = fakeNovu(
    [...beforeTheRename.filter((id) => id !== "payment"), "a", "b", "c", "d"],
    { staleGet: ["payment"] },
  );
  await run(fake, ["payment", "subscription"]);

  expect(fake.ids()).toContain("mentorship");
});

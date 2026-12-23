// @vitest-environment node

/**
 * The sync writes only workflows that are already live, so a plan that allows no
 * new one still takes every template. Novu and the database are doubles.
 */

const { triggers, upserts, userFindMany } = vi.hoisted(() => ({
  triggers: [] as { workflowId: string; payload: { event?: string } }[],
  upserts: [] as { create: Record<string, unknown> }[],
  userFindMany: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findMany: userFindMany },
    notificationOutbox: {
      upsert: async (query: { create: Record<string, unknown> }) => {
        upserts.push(query);
        return { id: `nx-${upserts.length}`, attempts: 0, ...query.create };
      },
      updateMany: async () => ({ count: 1 }),
    },
  },
}));

vi.mock("@/lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({
    trigger: async (event: (typeof triggers)[number]) => {
      triggers.push(event);
      return { result: { status: "processed" } };
    },
  }),
}));

import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CreateWorkflowDto,
  UpdateWorkflowDto,
} from "@novu/api/models/components";
import { NovuError } from "@novu/api/models/errors";
import { attemptTrigger, stageTrigger } from "@/lib/novu/outbox";
import { resolveRecipientBellPolicy } from "@/lib/novu/policy";
import {
  NOVU_CATEGORY,
  type NovuWorkflowId,
} from "@/lib/novu/templates/types";
import { allWorkflowDtos, templateFor, toWire } from "@/lib/novu/templates";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { planSync, writePlan } from "@/scripts/novu/sync-workflows";

const DEVELOPMENT = [
  "session-media",
  "payment",
  "refund",
  "payout",
  "referral",
  "subscription",
  "trial",
  "support-ticket",
  "feedback",
  "account",
  "collaborator",
  "platform",
  "org-billing",
  "org-membership",
  "org-program",
];
/** Production also holds the workflow the build before the release triggers. */
const PRODUCTION = [...DEVELOPMENT, "appointment"];

const READ_ONLY = {
  all: { enabled: true, readOnly: true },
  channels: { in_app: { enabled: true } },
};

const liveOf = (dto: CreateWorkflowDto) => ({
  ...dto,
  preferences: { user: READ_ONLY, default: READ_ONLY },
  steps: dto.steps.map((s) => ({ ...s, id: "step-1", stepId: "in-app" })),
});

/** An older document under `id`: every field the sync writes may differ. */
const stale = (id: string) =>
  liveOf({
    workflowId: id,
    name: id,
    tags: [],
    active: true,
    steps: [{ name: "In-app", type: "in_app", controlValues: { body: "old" } }],
  });

/** A plan with no room for another workflow: every create is refused. */
function fakeNovu(ids: string[]) {
  const current = new Map(
    allWorkflowDtos().map((dto) => [dto.workflowId, liveOf(dto)]),
  );
  const live = new Map(
    ids.map((id) => [
      id,
      id === "subscription" ? stale(id) : (current.get(id) ?? stale(id)),
    ]),
  );
  const writes: { call: string; dto?: UpdateWorkflowDto }[] = [];
  const workflows = {
    get: async (id: string) => {
      const found = live.get(id);
      if (!found) {
        throw Object.assign(Object.create(NovuError.prototype), {
          statusCode: 404,
        });
      }
      return { result: found };
    },
    list: async () => ({ result: { workflows: [...live.values()] } }),
    create: async (dto: CreateWorkflowDto) => {
      writes.push({ call: `create ${dto.workflowId}` });
    },
    delete: async (id: string) => {
      writes.push({ call: `delete ${id}` });
    },
    update: async (dto: UpdateWorkflowDto, id: string) => {
      writes.push({ call: `update ${id}`, dto });
    },
  };
  return {
    novu: { workflows } as unknown as Parameters<typeof planSync>[0],
    writes,
  };
}

const events = Object.values(NOVU_WORKFLOWS) as NovuWorkflowId[];

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  triggers.length = 0;
  upserts.length = 0;
});

describe.each([
  ["Development", DEVELOPMENT, []],
  ["Production", PRODUCTION, ["appointment"]],
])("a push run against %s", (_name, ids, leftInPlace) => {
  it("updates in place, with no create and no delete", async () => {
    const fake = fakeNovu(ids);
    const items = await planSync(fake.novu, { named: "" });
    await writePlan(fake.novu, items);

    const plans = items.map(({ p }) => p);
    expect(plans.filter((p) => p.action === "foreign")).toEqual(
      leftInPlace.map((id) => ({ action: "foreign", id })),
    );
    expect(
      plans.filter((p) => p.action !== "foreign").map((p) => p.action),
    ).toEqual(
      DEVELOPMENT.map(() => expect.stringMatching(/^(update|unchanged)$/)),
    );
    expect(fake.writes.map((w) => w.call)).toEqual(["update subscription"]);
    const [{ dto }] = fake.writes;
    expect(dto).toMatchObject({
      name: "Appointments and mentorships",
      active: true,
      tags: ["appointments", "mentorships"],
      steps: [{ id: "step-1", stepId: "in-app" }],
    });
  });

  it("delivers every event to a live workflow tagged with its switch", () => {
    const tags = new Map(
      allWorkflowDtos().map((dto) => [dto.workflowId, dto.tags]),
    );
    for (const event of events) {
      const { workflowId } = toWire(event, {});
      const category = templateFor(event)!.category;
      expect(ids).toContain(workflowId);
      if (category) {
        expect(tags.get(workflowId)).toContain(NOVU_CATEGORY[category]);
      }
    }
  });
});

it("carries all 22 booking and mentorship events in one document", () => {
  const shared = allWorkflowDtos().find(
    (dto) => dto.workflowId === "subscription",
  )!;
  const { body } = shared.steps[0]!.controlValues as { body: string };

  expect(body.match(/\{% when '/g)).toHaveLength(22);
});

it.each<NovuWorkflowId>(["appointment-booked", "subscription-started"])(
  "sends a waiting %s row, which holds the event, on the shared workflow",
  async (event) => {
    userFindMany.mockResolvedValue([
      { id: "u1", erasedAt: null, notificationPreferences: null },
    ]);
    const row = await stageTrigger({
      workflowId: event,
      kind: "SINGLE",
      recipients: ["u1"],
      payload: { planTitle: "Systems" },
    });
    expect(upserts[0]!.create.workflowId).toBe(event);

    await attemptTrigger(row!);

    expect(triggers).toMatchObject([
      { workflowId: "subscription", payload: { event } },
    ]);
  },
);

it("keeps each event on its own switch inside the shared workflow", async () => {
  userFindMany.mockResolvedValue([
    {
      id: "u1",
      erasedAt: null,
      notificationPreferences: {
        allNotifications: true,
        inAppEnabled: true,
        appointmentReminders: true,
        mentorshipAlerts: false,
      },
    },
  ]);

  await expect(
    resolveRecipientBellPolicy("appointment-booked", ["u1"]),
  ).resolves.toEqual({ allowedRecipients: ["u1"] });
  await expect(
    resolveRecipientBellPolicy("subscription-started", ["u1"]),
  ).resolves.toEqual({ allowedRecipients: [] });
});

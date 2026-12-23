/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockSession = vi.hoisted(() => ({ user: { id: "", role: "USER" } }));
const mockContexts = vi.hoisted(() => vi.fn());

vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<
        typeof import("../fixtures/chat-channel-harness.vt")
      >("../fixtures/chat-channel-harness.vt")
    ).prismaModule,
);
vi.mock(
  "@/lib/stream-client",
  async () =>
    (
      await vi.importActual<
        typeof import("../fixtures/chat-channel-harness.vt")
      >("../fixtures/chat-channel-harness.vt")
    ).streamClientModule,
);
vi.mock("@/lib/stream/chat-channel/desired-state", async () =>
  (
    await vi.importActual<typeof import("../fixtures/chat-channel-harness.vt")>(
      "../fixtures/chat-channel-harness.vt",
    )
  ).desiredStateModule(),
);
vi.mock(
  "@/actions/stream/chat/user.action",
  async () =>
    (
      await vi.importActual<
        typeof import("../fixtures/chat-channel-harness.vt")
      >("../fixtures/chat-channel-harness.vt")
    ).sideModules.userAction,
);
vi.mock(
  "@/lib/stream/system-message",
  async () =>
    (
      await vi.importActual<
        typeof import("../fixtures/chat-channel-harness.vt")
      >("../fixtures/chat-channel-harness.vt")
    ).sideModules.systemMessage,
);
vi.mock(
  "@/lib/observability/run-failures",
  async () =>
    (
      await vi.importActual<
        typeof import("../fixtures/chat-channel-harness.vt")
      >("../fixtures/chat-channel-harness.vt")
    ).sideModules.runFailures,
);
vi.mock("@/lib/auth-helpers", async () => ({
  ...(
    await vi.importActual<typeof import("../fixtures/chat-channel-harness.vt")>(
      "../fixtures/chat-channel-harness.vt",
    )
  ).sideModules.authHelpers,
  requireApiAuth: async () => ({ session: mockSession }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  streamApiLimiter: {},
}));
vi.mock("@/lib/stream/dm-eligibility", () => ({
  pairBookingContexts: (...a: unknown[]) => mockContexts(...a),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { POST } from "@/app/api/stream/channels/open/route";
import { openChannelBodySchema } from "@/schemas/stream-channels";
import { getDmChannelId } from "@/lib/stream-utils";
import {
  A,
  B,
  C,
  desired,
  fakeChannel,
  fakes,
  record,
  resetFakes,
  world,
} from "../fixtures/chat-channel-harness.vt";

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/stream/channels/open", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

const as = (id: string, role = "USER") => {
  mockSession.user = { id, role };
};

beforeEach(() => {
  resetFakes();
  mockContexts.mockResolvedValue({ personalAllowed: true, organizations: [] });
});

describe("POST /api/stream/channels/open", () => {
  it("opens a direct message and puts a missing counterpart back", async () => {
    as(A);
    const id = getDmChannelId(A, B);
    const empty = fakeChannel(`messaging:${id}`, {}, { [A]: "channel_member" });
    world([record(id)], { [id]: desired() }, [empty]);

    const res = await post({ kind: "dm", counterpartyUserId: B });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      channelType: "messaging",
      channelId: id,
    });
    expect(empty.addMembers).toHaveBeenCalledWith([B]);
    expect(empty.show).toHaveBeenCalledWith(A);
  });

  it("refuses someone the channel no longer requires, such as a removed organisation member", async () => {
    as(B);
    mockContexts.mockResolvedValue({
      personalAllowed: false,
      organizations: ["org-1"],
    });
    fakes.desired.mockImplementation(
      async (rows: { id: string }[]) =>
        new Map(
          rows.map((r) => [
            r.id,
            desired({ required: new Map([[A, "member"]]) }),
          ]),
        ),
    );

    const res = await post({
      kind: "dm",
      counterpartyUserId: A,
      organizationId: "org-1",
    });

    expect(res.status).toBe(403);
    expect(fakes.rows.createMany).not.toHaveBeenCalled();
  });

  it("answers 423 for a read-only team chat", async () => {
    as(A);
    const team = record("collab-webinar-p1", {
      kind: "PLAN_TEAM",
      webinarPlanId: "p1",
    });
    world([team], {}, [
      fakeChannel("messaging:collab-webinar-p1", {
        frozen: true,
        frozen_reason: "DORMANT",
      }),
    ]);
    fakes.desired.mockImplementation(
      async (rows: { id: string }[]) =>
        new Map(
          rows.map((r) => [
            r.id,
            desired({
              required: new Map([[A, "moderator"]]),
              frozen: "DORMANT",
            }),
          ]),
        ),
    );

    const res = await post({ kind: "collab", webinarPlanId: "p1" });

    expect(res.status).toBe(423);
    expect((await res.json()).code).toBe("CHANNEL_FROZEN");
  });

  it.each([
    ["staff", "STAFF", new Set<string>()],
    ["an organisation operator", "USER", new Set([C])],
  ])("adds %s to a team chat they may read", async (_who, role, permitted) => {
    as(C, role);
    const channel = fakeChannel(
      "messaging:collab-webinar-p1",
      {},
      { [A]: "channel_moderator" },
    );
    world(
      [record("collab-webinar-p1", { kind: "PLAN_TEAM", webinarPlanId: "p1" })],
      {},
      [channel],
    );
    fakes.desired.mockImplementation(
      async (rows: { id: string }[]) =>
        new Map(
          rows.map((r) => [
            r.id,
            desired({ required: new Map([[A, "moderator"]]), permitted }),
          ]),
        ),
    );

    const res = await post({ kind: "collab", webinarPlanId: "p1" });

    expect(res.status).toBe(200);
    expect(channel.addMembers).toHaveBeenCalledWith([C]);
  });

  it("does not open an event chat to staff who hold no seat", async () => {
    as(C, "STAFF");
    fakes.desired.mockImplementation(
      async (rows: { id: string }[]) =>
        new Map(
          rows.map((r) => [
            r.id,
            desired({ required: new Map([[A, "moderator"]]) }),
          ]),
        ),
    );

    const res = await post({
      kind: "event",
      eventType: "webinar",
      eventId: "w1",
    });

    expect(res.status).toBe(403);
  });

  it("does not add an operator whose access is gone by the time the chat is written", async () => {
    as(C);
    const channel = fakeChannel(
      "messaging:collab-webinar-p1",
      {},
      { [A]: "channel_moderator" },
    );
    world(
      [record("collab-webinar-p1", { kind: "PLAN_TEAM", webinarPlanId: "p1" })],
      {},
      [channel],
    );
    const host = new Map([[A, "moderator" as const]]);
    // Admitted on the first read; the role is gone when the write's read happens.
    fakes.desired
      .mockImplementationOnce(
        async (rows: { id: string }[]) =>
          new Map(
            rows.map((r) => [
              r.id,
              desired({ required: host, permitted: new Set([C]) }),
            ]),
          ),
      )
      .mockImplementation(
        async (rows: { id: string }[]) =>
          new Map(rows.map((r) => [r.id, desired({ required: host })])),
      );

    const res = await post({ kind: "collab", webinarPlanId: "p1" });

    expect(res.status).toBe(403);
    expect(channel.addMembers).not.toHaveBeenCalledWith([C]);
  });

  it("does not open a cancelled or deleted event's chat", async () => {
    as(A);
    fakes.events.set("w-cancelled", { status: "CANCELLED", deletedAt: null });
    fakes.events.set("w-deleted", {
      status: "SCHEDULED",
      deletedAt: new Date(),
    });

    for (const eventId of ["w-cancelled", "w-deleted"]) {
      const res = await post({ kind: "event", eventType: "webinar", eventId });
      expect(res.status).toBe(404);
    }
    expect(fakes.rows.createMany).not.toHaveBeenCalled();
  });

  it("creates a plan's team chat that has only its host", async () => {
    as(A);
    const cid = "messaging:collab-webinar-p1";
    world(
      [record("collab-webinar-p1", { kind: "PLAN_TEAM", webinarPlanId: "p1" })],
      {},
      [],
    );
    const created = fakeChannel(cid, {});
    fakes.channels.set(cid, created);
    fakes.desired.mockImplementation(
      async (rows: { id: string }[]) =>
        new Map(
          rows.map((r) => [
            r.id,
            desired({ required: new Map([[A, "moderator"]]) }),
          ]),
        ),
    );

    const res = await post({ kind: "collab", webinarPlanId: "p1" });

    expect(created.create).toHaveBeenCalled();
    expect(res.status).toBe(200);
  });

  it("does not answer success for a channel that does not exist", async () => {
    as(A);
    const id = getDmChannelId(A, B);
    world([record(id)], {}, []);
    // The other side is erased: A may read what is there, but nothing is created.
    fakes.desired.mockImplementation(
      async (rows: { id: string }[]) =>
        new Map(
          rows.map((r) => [
            r.id,
            desired({
              required: new Map(),
              permitted: new Set([A, B]),
              exists: false,
            }),
          ]),
        ),
    );

    const res = await post({ kind: "dm", counterpartyUserId: B });

    expect(res.status).toBe(404);
  });

  it("accepts what the create dialog sends for an event-linked channel", () => {
    const sent = { kind: "event", eventType: "class", eventId: "c1" };
    expect(openChannelBodySchema.parse(sent)).toEqual(sent);
  });
});

/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";

const mockSession = { user: { id: "", role: "USER" } };
const mockContexts = jest.fn();

jest.mock(
  "@/lib/prisma",
  () => jest.requireActual("../fixtures/chat-channel-harness").prismaModule,
);
jest.mock(
  "@/lib/stream-client",
  () =>
    jest.requireActual("../fixtures/chat-channel-harness").streamClientModule,
);
jest.mock("@/lib/stream/chat-channel/desired-state", () =>
  jest.requireActual("../fixtures/chat-channel-harness").desiredStateModule(),
);
jest.mock(
  "@/actions/stream/chat/user.action",
  () =>
    jest.requireActual("../fixtures/chat-channel-harness").sideModules
      .userAction,
);
jest.mock(
  "@/lib/stream/system-message",
  () =>
    jest.requireActual("../fixtures/chat-channel-harness").sideModules
      .systemMessage,
);
jest.mock(
  "@/lib/observability/run-failures",
  () =>
    jest.requireActual("../fixtures/chat-channel-harness").sideModules
      .runFailures,
);
jest.mock("@/lib/auth-helpers", () => ({
  ...jest.requireActual("../fixtures/chat-channel-harness").sideModules
    .authHelpers,
  requireApiAuth: async () => ({ session: mockSession }),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  streamApiLimiter: {},
}));
jest.mock("@/lib/stream/dm-eligibility", () => ({
  pairBookingContexts: (...a: unknown[]) => mockContexts(...a),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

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
} from "../fixtures/chat-channel-harness";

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

  it("accepts what the create dialog sends for an event-linked channel", () => {
    const sent = { kind: "event", eventType: "class", eventId: "c1" };
    expect(openChannelBodySchema.parse(sent)).toEqual(sent);
  });
});

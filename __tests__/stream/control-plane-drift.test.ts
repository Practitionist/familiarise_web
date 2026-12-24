/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockReportMessage = vi.hoisted(() => vi.fn());

vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReportMessage(...a),
}));
vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => true,
  getStreamVideoClient: vi.fn(),
}));

import {
  detectStreamControlPlaneDrift,
  type ControlPlaneReader,
} from "../../lib/stream/control-plane-drift";
import {
  desiredEventTypesByProduct,
  expectedWebhookUrl,
  intendedDefaultCallTypeGrants,
} from "../../lib/stream/control-plane-contract";
import {
  CHANNEL_MODERATOR_KEPT,
  INTENDED_CHAT_USER,
  liveDefaultCallType,
} from "../fixtures/stream-live-grants";

const APP_URL = "https://familiarisenow.com";

type Grants = Record<string, string[]>;

const inUseChat = (): Grants => ({
  user: [...INTENDED_CHAT_USER],
  channel_moderator: [...CHANNEL_MODERATOR_KEPT],
  admin: ["create-channel", "truncate-channel", "update-channel-members"],
});
const unusedChat = (): Grants => ({
  user: [],
  channel_member: [],
  channel_moderator: [],
  admin: ["create-channel"],
});

function compliantState() {
  const byProduct = desiredEventTypesByProduct();
  const hookFor = (id: string, product: "chat" | "video") => ({
    id,
    hook_type: "webhook",
    enabled: true,
    product,
    webhook_url: expectedWebhookUrl(APP_URL),
    event_types: [...byProduct[product]],
  });
  const unused: Grants = {
    user: [],
    guest: [],
    call_member: [],
    admin: ["create-call", "join-call", "start-recording"],
  };
  return {
    app: {
      guest_user_creation_disabled: true,
      event_hooks: [hookFor("hook_1", "video"), hookFor("hook_chat", "chat")],
      reminders_interval: 1800,
      channel_configs: { messaging: { reminders: true, read_events: true } },
    },
    roles: [{ name: "co_presenter" }, { name: "viewer" }],
    windows: { message_edit_window: 900, message_delete_window: 900 },
    chat: {
      messaging: inUseChat(),
      team: inUseChat(),
      agent: unusedChat(),
      commerce: unusedChat(),
      gaming: unusedChat(),
      livestream: unusedChat(),
    } as Record<string, Grants>,
    types: {
      default: {
        grants: intendedDefaultCallTypeGrants({
          admin: ["create-call", "end-call"],
        }),
        settings: { session: { inactivity_timeout_seconds: 300 } },
      },
      livestream: { grants: structuredClone(unused) },
      audio_room: { grants: structuredClone(unused) },
      development: { grants: structuredClone(unused) },
      audio_call: { grants: structuredClone(unused) },
      agent: { grants: structuredClone(unused) },
    } as Record<
      string,
      {
        grants: Grants;
        settings?: { session: { inactivity_timeout_seconds: number } };
      }
    >,
  };
}

function readerFor(
  state: ReturnType<typeof compliantState>,
): ControlPlaneReader {
  return {
    getApp: async () => ({ app: state.app }),
    listRoles: async () => ({ roles: state.roles }),
    video: {
      getCallType: async ({ name }) => state.types[name],
    },
    getChatType: async (type) => ({
      grants: state.chat[type],
      ...state.windows,
    }),
  };
}

async function detect(state: ReturnType<typeof compliantState>) {
  return detectStreamControlPlaneDrift({
    client: readerFor(state),
    appUrl: APP_URL,
  });
}

beforeEach(() => vi.clearAllMocks());

describe("detectStreamControlPlaneDrift", () => {
  it("reports nothing and stays silent when Stream matches the contract", async () => {
    const result = await detect(compliantState());
    expect(result).toMatchObject({ drifted: false, findings: [] });
    expect(mockReportMessage).not.toHaveBeenCalled();
  });

  it("flags a disabled hook", async () => {
    const state = compliantState();
    state.app.event_hooks[0].enabled = false;
    expect((await detect(state)).findings).toContain("webhook:hook_1:disabled");
  });

  it("flags a hook redirected to another URL", async () => {
    const state = compliantState();
    state.app.event_hooks[0].webhook_url =
      "https://evil.example/api/stream/webhooks";
    const { findings } = await detect(state);
    expect(findings).toContain("webhook:hook_1:url");
    expect(JSON.stringify(findings)).not.toContain("evil.example");
  });

  it("flags a missing event type", async () => {
    const state = compliantState();
    state.app.event_hooks[0].event_types =
      state.app.event_hooks[0].event_types.slice(1);
    expect(
      (await detect(state)).findings.some((f) => f.includes(":missing:")),
    ).toBe(true);
  });

  it("requires a chat hook for the unread reminder and reminders on messaging", async () => {
    expect(desiredEventTypesByProduct().chat).toEqual([
      "user.unread_message_reminder",
    ]);
    const state = compliantState();
    state.app.event_hooks = state.app.event_hooks.slice(0, 1);
    state.app.reminders_interval = 300;
    state.app.channel_configs.messaging.reminders = false;
    expect((await detect(state)).findings).toEqual(
      expect.arrayContaining([
        "webhook:unplaceable:chat:user.unread_message_reminder",
        "channel_type:messaging:reminders",
        "app:reminders_interval",
      ]),
    );
  });

  it("flags a chat type whose messages can be edited at any time", async () => {
    const state = compliantState();
    state.windows.message_edit_window = 0;
    expect((await detect(state)).findings).toEqual([
      "channel_type:messaging:message_edit_window",
      "channel_type:team:message_edit_window",
    ]);
  });

  it("flags create-call granted to the user role on livestream", async () => {
    const state = compliantState();
    state.types.livestream.grants.user.push("create-call");
    expect((await detect(state)).findings).toContain(
      "call_type:livestream:grant:user:create-call",
    );
  });

  it("flags a user role still holding an owner-scoped member or history grant on messaging", async () => {
    const state = compliantState();
    state.chat.messaging.user.push("update-channel-members-owner");
    expect((await detect(state)).findings).toEqual([
      "channel_type:messaging:grant:user:update-channel-members-owner",
    ]);
  });

  it("flags create-channel, a creator grant and a structural moderator grant on both types in use", async () => {
    const state = compliantState();
    for (const type of ["messaging", "team"]) {
      state.chat[type].user.push("create-channel", "truncate-channel-owner");
      state.chat[type].channel_moderator.push("update-channel-members");
    }
    expect((await detect(state)).findings).toEqual(
      ["messaging", "team"].flatMap((type) => [
        `channel_type:${type}:grant:channel_moderator:update-channel-members`,
        `channel_type:${type}:grant:user:create-channel`,
        `channel_type:${type}:grant:user:truncate-channel-owner`,
      ]),
    );
  });

  it("flags any end-user grant on an unused chat type", async () => {
    const state = compliantState();
    state.chat.gaming.user.push("create-channel");
    state.chat.livestream.channel_member.push("read-channel");
    expect((await detect(state)).findings).toEqual([
      "channel_type:gaming:grant:user:create-channel",
      "channel_type:livestream:grant:channel_member:read-channel",
    ]);
  });

  it("flags reach and billable grants on audio_call and agent", async () => {
    const state = compliantState();
    state.types.audio_call.grants.user.push("create-call", "start-recording");
    state.types.agent.grants.call_member.push("join-call");
    expect((await detect(state)).findings).toEqual([
      "call_type:audio_call:grant:user:create-call",
      "call_type:audio_call:grant:user:start-recording",
      "call_type:agent:grant:call_member:join-call",
    ]);
  });

  it("flags a creator-scoped update or member grant on default", async () => {
    const state = compliantState();
    state.types.default.grants.user.push("update-call-settings-owner");
    state.types.default.grants.call_member.push(
      "update-call-permissions-owner",
      "remove-call-member-owner",
    );
    expect((await detect(state)).findings).toEqual([
      "call_type:default:grant:call_member:remove-call-member-owner",
      "call_type:default:grant:call_member:update-call-permissions-owner",
      "call_type:default:grant:user:update-call-settings-owner",
    ]);
  });

  type State = ReturnType<typeof compliantState>;
  it.each<[string, (s: State) => void, string]>([
    [
      "a user who is not a member holding read-call on default",
      (s) => s.types.default.grants.user.push("read-call"),
      "call_type:default:grant:user:read-call",
    ],
    [
      "a guest holding read-call on default",
      (s) => (s.types.default.grants.guest = ["read-call"]),
      "call_type:default:grant:guest:read-call",
    ],
    [
      "call_member holding list-transcriptions",
      (s) => s.types.default.grants.call_member.push("list-transcriptions"),
      "call_type:default:grant:call_member:list-transcriptions",
    ],
    [
      "update-call-member-role-owner on default",
      (s) =>
        s.types.default.grants.call_member.push(
          "update-call-member-role-owner",
        ),
      "call_type:default:grant:call_member:update-call-member-role-owner",
    ],
    [
      "a channel-owner-scoped grant on user",
      (s) => s.chat.team.user.push("read-channel-owner"),
      "channel_type:team:grant:user:read-channel-owner",
    ],
    [
      "channel_moderator holding ban",
      (s) => s.chat.messaging.channel_moderator.push("ban-channel-member"),
      "channel_type:messaging:grant:channel_moderator:ban-channel-member",
    ],
    [
      "channel_moderator holding slow mode",
      (s) => s.chat.team.channel_moderator.push("update-channel-cooldown"),
      "channel_type:team:grant:channel_moderator:update-channel-cooldown",
    ],
    [
      "an unused call type with any end-user grant",
      (s) => s.types.audio_call.grants.call_member.push("read-call"),
      "call_type:audio_call:grant:call_member:read-call",
    ],
  ])("flags %s", async (_name, mutate, finding) => {
    const state = compliantState();
    mutate(state);
    expect((await detect(state)).findings).toEqual([finding]);
  });

  it.each(["co_presenter", "viewer"])(
    "a missing %s role is a finding, and so are its missing grants",
    async (role) => {
      const state = compliantState();
      state.roles = state.roles.filter((r) => r.name !== role);
      delete state.types.default.grants[role];
      const { findings } = await detect(state);
      expect(findings).toContain(`role:${role}:missing`);
      expect(findings).toContain(`call_type:default:grant:${role}:-join-call`);
    },
  );

  describe("while the live app still holds the grants the last apply removes", () => {
    const beforeRemoval = () => {
      const state = compliantState();
      const { call_member, co_presenter } = liveDefaultCallType();
      Object.assign(state.types.default.grants, { call_member, co_presenter });
      return state;
    };

    it("lists them as planned and sends nothing", async () => {
      const result = await detect(beforeRemoval());
      expect(result).toMatchObject({ drifted: false, findings: [] });
      expect(result.plannedRemovals).toHaveLength(8);
      expect(result.plannedRemovals).toContain(
        "call_type:default:grant:call_member:mute-users-owner",
      );
      expect(mockReportMessage).not.toHaveBeenCalled();
    });

    it.each([
      ["an extra call_member grant", "call_member", "end-call"],
      ["a planned grant on another role", "viewer", "transcode"],
      ["a wider scope of a planned grant", "call_member", "mute-users"],
    ])("still reports %s", async (_what, role, perm) => {
      const state = beforeRemoval();
      state.types.default.grants[role] = [
        ...state.types.default.grants[role],
        perm,
      ];
      expect((await detect(state)).findings).toEqual([
        `call_type:default:grant:${role}:${perm}`,
      ]);
      expect(mockReportMessage).toHaveBeenCalledTimes(1);
    });
  });

  it("flags broad member grants, the inactivity timeout and guest creation", async () => {
    const state = compliantState();
    state.types.default.grants.user.push("remove-call-member");
    state.types.default.settings = {
      session: { inactivity_timeout_seconds: 60 },
    };
    state.app.guest_user_creation_disabled = false;
    const { findings } = await detect(state);
    expect(findings).toContain(
      "call_type:default:grant:user:remove-call-member",
    );
    expect(findings).toContain("call_type:default:inactivity_timeout");
    expect(findings).toContain("app:guest_user_creation_disabled");
  });

  it("sends exactly one Sentry message per run, listing keys only", async () => {
    const state = compliantState();
    state.app.event_hooks[0].enabled = false;
    state.types.livestream.grants.user.push("create-call");

    await detect(state);

    expect(mockReportMessage).toHaveBeenCalledTimes(1);
    const [message, opts] = mockReportMessage.mock.calls[0];
    expect(message).toContain("2 finding");
    expect(opts.extra.findings).toEqual(
      expect.arrayContaining([
        "webhook:hook_1:disabled",
        "call_type:livestream:grant:user:create-call",
      ]),
    );
  });

  it("never calls a Stream write", async () => {
    const reader = readerFor(compliantState());
    const writes = vi.fn();
    const guarded = new Proxy(reader, {
      get: (t, k) =>
        typeof k === "string" && /^(update|create|delete)/.test(k)
          ? writes
          : Reflect.get(t, k),
    });
    await detectStreamControlPlaneDrift({ client: guarded, appUrl: APP_URL });
    expect(writes).not.toHaveBeenCalled();
  });
});

/**
 * A stand-in for Stream's calls that keeps what Stream keeps: each call's creator, its
 * members' roles and the per-user permission overrides. `publishes` answers from the
 * contract's role grants with the override on top, as Stream does.
 */
import { CALL_ROLE_GRANTS } from "../../../lib/stream/control-plane-contract";
import {
  assertValidGetOrCreateCall,
  assertValidUpdateCallMembers,
  assertValidUpdateUserPermissions,
} from "../../../lib/stream/video-contracts";

interface Member {
  user_id: string;
  role: string;
}

class FakeCall {
  readonly roles = new Map<string, string>();
  readonly overrides = new Map<string, Map<string, boolean>>();
  readonly permissionWrites: { user_id: string }[] = [];
  readonly events: unknown[] = [];
  recording = false;
  /** Stream takes neither a stop nor a question about the call. */
  stopsDown = false;
  /** Stream starts the recording, but its answer is lost on the way back. */
  startAnswerLost = false;
  /** Refuses a permission write for someone who has not joined, as Stream may. */
  refusesStrangers = false;
  /** Who is in the room now, by Stream's word. */
  readonly connected = new Set<string>();
  /** Makes Stream fail when asked who is in the room. */
  presenceUnreadable = false;
  /** Everyone who could be heard at the instant Stream began to record. */
  heardAtStart: string[] = [];
  /** Runs once, just after Stream answered who is in the room / just before it applies a grant. */
  afterPresenceRead: (() => void) | null = null;
  beforeGrant: (() => Promise<unknown>) | null = null;
  /** Makes Stream fail every permission write. */
  permissionsDown = false;
  /** True until a host goes live. */
  backstage = true;
  /** Whose microphone, camera and screen the server muted. */
  readonly muted: string[] = [];
  constructor(readonly createdBy: string) {}

  publishes(userId: string, right = "send-audio"): boolean {
    const role = this.roles.get(userId);
    if (!role) return false;
    return (
      this.overrides.get(userId)?.get(right) ??
      (CALL_ROLE_GRANTS[role] ?? []).includes(right)
    );
  }
}

const gatewayTimeout = () =>
  Object.assign(new Error("gateway timeout"), { status: 504 });

const notFound = () =>
  Object.assign(new Error("Can't find call"), { status: 404, code: 16 });

type VendorOp =
  | "create"
  | "get"
  | "query"
  | "members"
  | "permissions"
  | "startRecording"
  | "stopRecording";

export const fakeRooms = {
  calls: new Map<string, FakeCall>(),
  users: new Set<string>(),
  upserts: 0,
  inFlight: null as { op: VendorOp; run: () => Promise<unknown> } | null,
  reset() {
    this.calls.clear();
    this.users.clear();
    this.upserts = 0;
    this.inFlight = null;
  },
  /** Runs `run` once, while the next `op` request is on its way to Stream and has not landed. */
  during(op: VendorOp, run: () => Promise<unknown>) {
    this.inFlight = { op, run };
  },
  async arrive(op: VendorOp) {
    if (this.inFlight?.op !== op) return;
    const { run } = this.inFlight;
    this.inFlight = null;
    await run();
  },
  /** A call Stream already holds although no Meeting names it. */
  seedCall(id: string, members: Member[]) {
    const call = new FakeCall("system-video");
    for (const m of members) call.roles.set(m.user_id, m.role);
    this.calls.set(id, call);
  },
  call(id: string): FakeCall {
    const call = this.calls.get(id);
    if (!call) throw notFound();
    return call;
  },
};

const videoCall = (id: string) => ({
  getOrCreate: async (payload: {
    data: { created_by_id: string; members?: Member[] };
  }) => {
    assertValidGetOrCreateCall(payload);
    const { created_by_id: createdBy, members = [] } = payload.data;
    await fakeRooms.arrive("create");
    if (!fakeRooms.users.has(createdBy)) {
      throw Object.assign(new Error("unknown creator"), { status: 400 });
    }
    let call = fakeRooms.calls.get(id);
    if (!call) {
      call = new FakeCall(createdBy);
      for (const m of members) call.roles.set(m.user_id, m.role);
      fakeRooms.calls.set(id, call);
    }
    return {
      members: [...call.roles].map(([user_id, role]) => ({ user_id, role })),
    };
  },
  updateCallMembers: async (payload: {
    update_members?: Member[];
    remove_members?: string[];
  }) => {
    assertValidUpdateCallMembers(payload);
    await fakeRooms.arrive("members");
    const call = fakeRooms.call(id);
    for (const m of payload.update_members ?? []) {
      call.roles.set(m.user_id, m.role);
    }
    for (const userId of payload.remove_members ?? []) {
      call.roles.delete(userId);
    }
    return {};
  },
  queryMembers: async (req: {
    filter_conditions?: { user_id: string | { $in: string[] } };
  }) => {
    const { roles } = fakeRooms.call(id);
    const asked = req.filter_conditions?.user_id ?? { $in: [...roles.keys()] };
    const members = (typeof asked === "string" ? [asked] : asked.$in).flatMap(
      (user_id) => {
        const role = roles.get(user_id);
        return role ? [{ user_id, role }] : [];
      },
    );
    // Read first, so what runs meanwhile is newer than the answer.
    await fakeRooms.arrive("query");
    return { members };
  },
  queryCallParticipants: async (req: {
    filter_conditions: { user_id: { $in: string[] } };
  }) => {
    const call = fakeRooms.call(id);
    if (call.presenceUnreadable) {
      throw Object.assign(new Error("gateway timeout"), { status: 504 });
    }
    const participants = req.filter_conditions.user_id.$in
      .filter((userId) => call.connected.has(userId))
      .map((userId) => ({ user: { id: userId } }));
    call.afterPresenceRead?.();
    return { participants, total_participants: call.connected.size };
  },
  updateUserPermissions: async (payload: {
    user_id: string;
    grant_permissions?: string[];
    revoke_permissions?: string[];
  }) => {
    assertValidUpdateUserPermissions(payload);
    await fakeRooms.arrive("permissions");
    const call = fakeRooms.call(id);
    if (payload.grant_permissions && call.beforeGrant) {
      const race = call.beforeGrant;
      call.beforeGrant = null;
      await race();
    }
    if (call.refusesStrangers && !call.roles.has(payload.user_id)) {
      throw Object.assign(new Error("not a member"), { status: 400 });
    }
    if (call.permissionsDown) {
      throw Object.assign(new Error("gateway timeout"), { status: 504 });
    }
    call.permissionWrites.push(payload);
    const held = call.overrides.get(payload.user_id) ?? new Map();
    for (const p of payload.grant_permissions ?? []) held.set(p, true);
    for (const p of payload.revoke_permissions ?? []) held.set(p, false);
    call.overrides.set(payload.user_id, held);
    return {};
  },
  muteUsers: async ({ user_ids = [] }: { user_ids?: string[] }) => {
    fakeRooms.call(id).muted.push(...user_ids);
    return {};
  },
  kickUser: async () => ({}),
  sendCallEvent: async ({ custom }: { custom: unknown }) => {
    fakeRooms.call(id).events.push(custom);
    return {};
  },
  startRecording: async () => {
    await fakeRooms.arrive("startRecording");
    const call = fakeRooms.call(id);
    call.recording = true;
    call.heardAtStart = [...call.roles.keys()].filter((u) => call.publishes(u));
    if (call.startAnswerLost) throw gatewayTimeout();
    return {};
  },
  stopRecording: async () => {
    await fakeRooms.arrive("stopRecording");
    const call = fakeRooms.call(id);
    if (call.stopsDown) throw gatewayTimeout();
    if (!call.recording) {
      throw Object.assign(new Error("not being recorded"), { status: 400 });
    }
    call.recording = false;
    return {};
  },
  get: async () => {
    const call = fakeRooms.calls.get(id);
    if (call?.stopsDown) throw gatewayTimeout();
    const answer = {
      call: {
        ended_at: null,
        session: null,
        backstage: call?.backstage ?? true,
        recording: call?.recording ?? false,
      },
    };
    await fakeRooms.arrive("get");
    return answer;
  },
});

export const fakeRoomsClient = {
  isStreamConfigured: () => true,
  withStreamCircuitBreaker: async <T>(
    op: () => Promise<T>,
    _fallback?: () => T,
    failures?: { add: (op: string, error: unknown) => void },
  ) => {
    try {
      return await op();
    } catch (error) {
      failures?.add("stream-circuit-breaker", error);
      throw error;
    }
  },
  streamHttpStatus: (e: { status?: number }) => e?.status ?? null,
  streamErrorCode: (e: { code?: number }) => e?.code ?? null,
  isExpectedStreamError: (e: { code?: number }) => e?.code === 16,
  isRateLimitError: (e: { status?: number }) => e?.status === 429,
  StreamUnavailableError: class StreamUnavailableError extends Error {},
  getStreamVideoClient: () => ({
    video: { call: (_type: string, id: string) => videoCall(id) },
  }),
  getStreamChatClient: () => ({
    upsertUser: async (user: { id: string }) => {
      fakeRooms.upserts++;
      fakeRooms.users.add(user.id);
      return {};
    },
    channel: () => ({ removeMembers: async () => ({}) }),
    queryChannels: async () => [],
  }),
};

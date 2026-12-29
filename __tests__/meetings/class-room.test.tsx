/**
 * @vitest-environment jsdom
 *
 * Open and locked class rooms as a learner and a host see them: the real room on a stand-in for
 * Stream and for our routes, whose requests and answers are held to the routes' own schemas.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import {
  roomLockAnswerSchema,
  roomLockRequestSchema,
  roomLockSchema,
  SPEAK_REFUSALS,
  speakAnswerSchema,
  STAGE_QA_EVENT_TYPES,
  stageChangedEventSchema,
} from "@/lib/meetings/stage-qa";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "me", role: "USER" } } }),
}));

interface Person {
  userId: string;
  name: string;
  roles: string[];
  publishedTracks: number[];
}

/** Stream as this page sees it; `change` tells the page. */
const stream = vi.hoisted(() => {
  const watchers = new Set<() => void>();
  const listeners = new Map<string, Set<(event: never) => void>>();
  const state = {
    version: 0,
    capabilities: [] as string[],
    callingState: "joined",
    isLive: true,
    appointmentType: "CLASS",
    sessionStartsAt: undefined as string | undefined,
    participants: [] as Person[],
  };
  const change = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    state.version++;
    for (const watcher of watchers) watcher();
  };
  const listen = (name: string, listener: (event: never) => void) => {
    const all = listeners.get(name) ?? new Set();
    listeners.set(name, all.add(listener));
    return () => void all.delete(listener);
  };
  const emit = (name: string, event: unknown) => {
    for (const listener of listeners.get(name) ?? []) listener(event as never);
  };
  /** As the SDK does, a device refuses to go on without the right to publish. */
  const device = (right: string) => {
    const manager = {
      enabled: false,
      enable: vi.fn(async () => {
        if (!state.capabilities.includes(right)) throw new Error("No right");
        manager.enabled = true;
        change({});
      }),
      disable: vi.fn(async () => {
        if (!manager.enabled) return;
        manager.enabled = false;
        change({});
      }),
      toggle: vi.fn(async () =>
        manager.enabled ? manager.disable() : manager.enable(),
      ),
    };
    return manager;
  };
  const call = {
    id: "call-1",
    currentUserId: "me",
    microphone: device("send-audio"),
    camera: device("send-video"),
    screenShare: { disable: vi.fn(async () => undefined) },
    state,
    streamClient: { on: listen },
    on: listen,
    get: vi.fn(async () => undefined),
    requestPermissions: vi.fn(async () => undefined),
    setDisconnectionTimeout: vi.fn(),
  };
  return { state, watchers, listeners, change, emit, call };
});

vi.mock("@stream-io/video-react-sdk", async () => {
  const { createElement, Fragment, useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react");
  const useStream = () =>
    useSyncExternalStore(
      (watcher) => {
        stream.watchers.add(watcher);
        return () => stream.watchers.delete(watcher);
      },
      () => stream.state.version,
    );
  const read =
    <T,>(value: () => T) =>
    () => {
      useStream();
      return value();
    };
  const nothing = () => null;
  const custom: Record<string, unknown> = { hostName: "Meera Krishnan" };
  return {
    CallingState: {
      JOINED: "joined",
      JOINING: "joining",
      LEFT: "left",
      MIGRATING: "migrating",
      OFFLINE: "offline",
      RECONNECTING: "reconnecting",
      RECONNECTING_FAILED: "reconnecting-failed",
    },
    OwnCapability: {
      CREATE_REACTION: "create-reaction",
      MUTE_USERS: "mute-users",
      SCREENSHARE: "screenshare",
      SEND_AUDIO: "send-audio",
      SEND_VIDEO: "send-video",
    },
    SfuModels: {
      CallEndedReason: { KICKED: 3 },
      ConnectionQuality: { POOR: 1 },
      TrackType: { VIDEO: 2 },
    },
    CallStats: nothing,
    DefaultReactionsMenu: nothing,
    defaultReactions: [],
    hasAudio: (person: Person) => person.publishedTracks.includes(1),
    PaginatedGridLayout: nothing,
    SpeakerLayout: nothing,
    SpeakingWhileMutedNotification: ({
      children,
    }: {
      children: React.ReactNode;
    }) => createElement(Fragment, null, children),
    useCall: () => stream.call,
    useCallStateHooks: () => ({
      useCallCallingState: read(() => stream.state.callingState),
      useCallCustomData: read(() =>
        Object.assign(custom, {
          appointmentType: stream.state.appointmentType,
          sessionStartsAt: stream.state.sessionStartsAt,
        }),
      ),
      useCallEndedAt: () => undefined,
      useCallSettings: () => ({ backstage: { enabled: true } }),
      useCameraState: read(() => ({
        camera: stream.call.camera,
        isEnabled: stream.call.camera.enabled,
        devices: [],
      })),
      useHasPermissions: () => false,
      useIsCallLive: read(() => stream.state.isLive),
      useLocalParticipant: () => ({ userId: "me" }),
      useMicrophoneState: read(() => ({
        microphone: stream.call.microphone,
        isEnabled: stream.call.microphone.enabled,
        devices: [],
      })),
      useOwnCapabilities: read(() => stream.state.capabilities),
      useParticipantCount: read(() => stream.state.participants.length),
      useParticipants: read(() => stream.state.participants),
    }),
  };
});

import MeetingRoom from "@/app/meetings/[id]/components/MeetingRoom";
import { formatTimeOfDay } from "@/app/meetings/[id]/session-info";
import { LOCK_NEWS_MS } from "@/app/meetings/[id]/components/useLockNews";

const VOICE = ["send-audio", "send-video"];
const VIEWER = ["join-call"];

interface Reply {
  status: number;
  body: unknown;
}
const ok = (body: unknown): Reply => ({ status: 200, body });

/** Our routes: what each answers next, and what each was sent. */
let room: {
  locked: boolean;
  speak: () => Promise<Reply> | Reply;
  setLock: (locked: boolean) => Promise<Reply> | Reply;
  readLock: () => Promise<Reply> | Reply;
  stage: () => Reply;
  consent: "GRANTED" | null;
  recordable: boolean;
  saveConsent: () => Promise<void> | void;
};
let sent: string[];

const answer = async (url: string, init?: RequestInit): Promise<Reply> => {
  const method = init?.method ?? "GET";
  const route = `${method} ${url.split("/").pop()}`;
  sent.push(route);
  if (route === "GET lock") return room.readLock();
  if (route === "POST lock") {
    const { locked } = roomLockRequestSchema.parse(
      JSON.parse(String(init?.body)),
    );
    return room.setLock(locked);
  }
  if (route === "POST speak") return room.speak();
  if (route === "POST stage") return room.stage();
  if (route === "GET stage") return ok({ userIds: [] });
  if (route === "DELETE stage") return ok({ lowered: true });
  if (route === "GET recording-info") {
    return ok({ meetingId: "m", recordingEnabled: room.recordable });
  }
  if (url.endsWith("/recording-consent")) {
    if (method === "POST") {
      await room.saveConsent();
      room.consent = "GRANTED";
    }
    return ok({
      required: true,
      regime: "GROUP",
      audience: "VIEWER",
      noticeVersion: 2,
      decision: room.consent,
      canChange: true,
      stopPending: false,
      recordingStopped: false,
    });
  }
  return { status: 404, body: {} };
};

const event = async (custom: Record<string, unknown>) =>
  act(async () => stream.emit("custom", { custom }));
const lockEvent = (locked: boolean) => {
  room.locked = locked;
  return event({ type: STAGE_QA_EVENT_TYPES.ROOM_LOCK_CHANGED, locked });
};
const rights = async (capabilities: string[]) =>
  act(async () => stream.change({ capabilities }));

/** A route whose answers come back only when the test sends them, the oldest first unless it says which. */
const heldBack = () => {
  const replies: ((r: Reply) => void)[] = [];
  return {
    ask: () => new Promise<Reply>((resolve) => replies.push(resolve)),
    reply: (body: unknown, index = 0) =>
      act(async () => replies.splice(index, 1)[0](ok(body))),
  };
};
const GRANTED = speakAnswerSchema.parse({
  outcome: "granted",
  permissions: VOICE,
});

/** The server grants, Stream says so, and only then the answer comes back. */
const grant = () => {
  stream.change({ capabilities: VOICE });
  return ok(GRANTED);
};
const refuse = (status: number, reason: string) => () => ({
  status,
  body: { error: "…", reason },
});

const button = (name: string | RegExp) =>
  screen.queryByRole("button", { name });
const press = async (name: string | RegExp) =>
  act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name })[0]);
  });
const line = () => screen.queryByTestId("lock-news")?.textContent;
const sign = () => screen.queryByTestId("lock-sign")?.textContent;
const said = () => toast.mock.calls.map(([{ title }]) => title);
const count = (route: string) => sent.filter((r) => r === route).length;

const enter = async (role: "participant" | "host" = "participant") => {
  const view = render(<MeetingRoom onRejoin={() => {}} role={role} />);
  await act(async () => undefined);
  return view;
};

const person = (
  userId: string,
  name: string,
  role: string,
  publishedTracks: number[] = [],
): Person => ({ userId, name, roles: ["user", role], publishedTracks });

beforeEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  stream.listeners.clear();
  stream.call.microphone.enabled = false;
  stream.call.camera.enabled = false;
  stream.change({
    capabilities: VIEWER,
    callingState: "joined",
    isLive: true,
    appointmentType: "CLASS",
    sessionStartsAt: undefined,
    participants: [person("host-1", "Meera", "host", [1, 2])],
  });
  sent = [];
  room = {
    locked: false,
    speak: grant,
    setLock: (locked) => {
      const changed = room.locked !== locked;
      room.locked = locked;
      return ok(
        roomLockAnswerSchema.parse({ locked, changed, stillHeard: [] }),
      );
    },
    readLock: () => ok(roomLockSchema.parse({ locked: room.locked })),
    stage: () => ok({ updated: true }),
    consent: null,
    recordable: false,
    saveConsent: () => undefined,
  };
  window.matchMedia = (query: string) =>
    ({
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as unknown as MediaQueryList;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { status, body } = await answer(url, init);
    return { ok: status < 400, status, json: async () => body };
  }) as unknown as typeof fetch;
});

describe("a learner in an open class room", () => {
  it.each([
    ["Unmute", "microphone", "camera"],
    ["Camera", "camera", "microphone"],
  ] as const)(
    "turns on only what they press: %s",
    async (name, pressed, other) => {
      await enter();
      expect(sign()).toBe("Room open");
      expect(line()).toBe(
        "The room is open. Turn on your microphone when you’d like to speak.",
      );
      expect(button("Raise hand")).toBeNull();

      await press(name);

      expect(count("POST speak")).toBe(1);
      expect(stream.call[pressed].enabled).toBe(true);
      expect(stream.call[other].enable).not.toHaveBeenCalled();
      // Their own press needs no message about being let on, nor a line telling them how to speak.
      expect(toast).not.toHaveBeenCalled();
      expect(line()).toBeUndefined();

      // From here it is an ordinary device: the server is not asked again.
      await press(pressed === "microphone" ? "Mute" : "Camera");
      expect(stream.call[pressed].enabled).toBe(false);
      expect(count("POST speak")).toBe(1);
    },
  );

  it("shows a slow answer, ignores a second press and adds the other device to it", async () => {
    let reply!: (r: Reply) => void;
    room.speak = () => new Promise((resolve) => (reply = resolve));
    await enter();

    await press("Unmute");
    const waiting = button("Turning on…");
    expect(waiting).toHaveAttribute("aria-busy", "true");
    fireEvent.click(waiting!);
    await press("Camera");
    expect(count("POST speak")).toBe(1);

    await act(async () => reply(grant()));

    expect(stream.call.microphone.enable).toHaveBeenCalledTimes(1);
    expect(stream.call.camera.enable).toHaveBeenCalledTimes(1);
    expect(button("Mute")).toBeInTheDocument();
  });

  it("keeps a camera pressed after the right came but before the answer", async () => {
    const speak = heldBack();
    room.speak = speak.ask;
    await enter();
    await press("Unmute");
    await rights(VOICE);
    await press("Camera");
    await speak.reply(GRANTED);

    expect(stream.call.microphone.enabled).toBe(true);
    expect(stream.call.camera.enabled).toBe(true);

    // Then both are ordinary devices again.
    await press("Mute");
    expect(stream.call.microphone.enabled).toBe(false);
    expect(count("POST speak")).toBe(1);
  });

  it("lets them mute a microphone that is on while the camera is still starting", async () => {
    const speak = heldBack();
    room.speak = speak.ask;
    stream.call.camera.enable.mockReturnValueOnce(new Promise(() => {}));
    await enter();
    await press("Camera");
    await press("Unmute");
    await rights(VOICE);
    await speak.reply(GRANTED);
    await press("Mute");
    expect(stream.call.microphone.enabled).toBe(false);
  });

  it("waits for Stream's word of the right before it turns anything on", async () => {
    room.speak = () =>
      ok({ outcome: "granted", permissions: ["send-audio", "send-video"] });
    await enter();
    await press("Unmute");
    expect(stream.call.microphone.enable).not.toHaveBeenCalled();
    await rights(VOICE);
    expect(stream.call.microphone.enabled).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });

  it("reads the call once when that word is lost, then says to press again", async () => {
    vi.useFakeTimers();
    room.speak = () => ok({ outcome: "granted", permissions: ["send-audio"] });
    await enter();
    await press("Unmute");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(stream.call.get).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(said()).toEqual(["That didn’t work"]);
    expect(stream.call.microphone.enable).not.toHaveBeenCalled();
    expect(button("Unmute")).toBeInTheDocument();
  });

  it("never turns a device on for someone who has left while they waited", async () => {
    let reply!: (r: Reply) => void;
    room.speak = () => new Promise((resolve) => (reply = resolve));
    const { unmount } = await enter();
    await press("Unmute");
    unmount();
    await act(async () => reply(grant()));
    expect(stream.call.microphone.enable).not.toHaveBeenCalled();
  });

  it("raises the hand when the server says the room is no longer open", async () => {
    room.speak = () => {
      room.locked = true;
      return ok(speakAnswerSchema.parse({ outcome: "raise_hand" }));
    };
    await enter();
    await press("Unmute");

    expect(stream.call.requestPermissions).toHaveBeenCalledWith({
      permissions: VOICE,
    });
    expect(said()).toEqual(["Hand raised"]);
    expect(sign()).toBe("Room locked");
    expect(button("Lower hand")).toBeInTheDocument();
    expect(stream.call.microphone.enable).not.toHaveBeenCalled();
  });

  it.each([
    [409, SPEAK_REFUSALS.NOT_LIVE, "The class isn’t running right now"],
    [403, SPEAK_REFUSALS.ACCESS_ENDED, "Your place in this class has ended"],
    [403, "unauthorized", "Your place in this class has ended"],
    [400, SPEAK_REFUSALS.HEARD_BY_ROLE, "You can already speak in this class"],
    [400, SPEAK_REFUSALS.NOT_A_CLASS, "You can’t turn that on yourself here"],
    [429, "rate_limited", "One moment, please"],
    [503, "unavailable", "That didn’t work"],
  ])("says in plain words why not: %i %s", async (status, reason, title) => {
    room.speak = refuse(status, reason);
    await enter();
    await press("Unmute");

    expect(said()).toEqual([title]);
    expect(toast.mock.calls[0][0].description).toMatch(/\.$/);
    expect(stream.call.microphone.enable).not.toHaveBeenCalled();
    // The button is there to try again.
    expect(button("Unmute")).not.toHaveAttribute("aria-busy");
  });

  it("says so when no answer comes, and works on the next press", async () => {
    room.speak = () => Promise.reject(new Error("offline"));
    await enter();
    await press("Unmute");
    expect(said()).toEqual(["That didn’t work"]);

    room.speak = grant;
    await press("Unmute");
    expect(stream.call.microphone.enabled).toBe(true);
  });

  it("says the device did not start when the browser refuses it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stream.call.microphone.enable.mockRejectedValueOnce(new Error("in use"));
    await enter();
    await press("Unmute");
    expect(said()).toEqual(["Your microphone didn’t start"]);
  });

  it("asks for the recording choice, then turns on what was pressed", async () => {
    room.recordable = true;
    await enter();
    await press("Camera");
    expect(count("POST speak")).toBe(0);
    const question = screen.getByRole("alertdialog");
    expect(question).toHaveTextContent("Allow recording to speak?");

    await act(async () => {
      fireEvent.click(within(question).getByText("Allow and turn on camera"));
    });

    expect(room.consent).toBe("GRANTED");
    expect(count("POST speak")).toBe(1);
    expect(stream.call.camera.enabled).toBe(true);
    expect(stream.call.microphone.enabled).toBe(false);
  });

  it("asks the same when only the server knows a yes is missing, and keeps them watching on a no", async () => {
    room.recordable = true;
    room.consent = "GRANTED";
    room.speak = refuse(409, SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED);
    await enter();
    await press("Unmute");
    expect(toast).not.toHaveBeenCalled();
    await press("Keep watching");

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(count("POST speak")).toBe(1);
    expect(stream.call.microphone.enable).not.toHaveBeenCalled();
  });

  it("offers nothing to press before the class starts", async () => {
    stream.change({ isLive: false });
    await enter();
    expect(sign()).toBe("Room open");
    expect(button("Unmute")).toBeNull();
    expect(button("Raise hand")).toBeNull();
    expect(line()).toBeUndefined();

    await act(async () => stream.change({ isLive: true }));
    expect(button("Unmute")).toBeInTheDocument();
    expect(line()).toContain("The room is open.");
  });
});

describe("a lock, as a learner sees it", () => {
  const speaking = async () => {
    await enter();
    await press("Unmute");
    expect(stream.call.microphone.enabled).toBe(true);
    toast.mockClear();
  };
  /** Our server saves the lock, Stream takes the right, and the event comes last. */
  const silencedByLock = async () => {
    room.locked = true;
    await rights(VIEWER);
    await lockEvent(true);
  };
  const why =
    "The host locked the room, so your microphone and camera are off. Raise your hand to speak.";

  it("mutes them, swaps the buttons and says why, once", async () => {
    await speaking();
    screen.getByRole("button", { name: "Mute" }).focus();

    await silencedByLock();

    expect(line()).toBe(why);
    expect(screen.getByTestId("lock-news").parentElement).toHaveAttribute(
      "aria-live",
      "polite",
    );
    expect(sign()).toBe("Room locked");
    expect(button("Mute")).toBeNull();
    expect(button("Raise hand")).toHaveFocus();
    expect(stream.call.microphone.enabled).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it("explains it the same when the event comes before Stream takes the right", async () => {
    await speaking();
    await lockEvent(true);
    expect(stream.call.microphone.enabled).toBe(false);
    await rights(VIEWER);
    expect(line()).toBe(why);
    expect(toast).not.toHaveBeenCalled();
  });

  it("explains it the same when both arrive at one moment", async () => {
    await speaking();
    room.locked = true;
    await act(async () => {
      stream.change({ capabilities: VIEWER });
      stream.emit("custom", {
        custom: { type: STAGE_QA_EVENT_TYPES.ROOM_LOCK_CHANGED, locked: true },
      });
    });
    expect(line()).toBe(why);
    expect(toast).not.toHaveBeenCalled();
  });

  it("keeps the reason on screen until they raise a hand", async () => {
    await speaking();
    vi.useFakeTimers();
    await silencedByLock();
    await act(async () => vi.advanceTimersByTimeAsync(LOCK_NEWS_MS * 2));
    expect(line()).toBe(why);
    await press("Raise hand");
    expect(line()).toBeUndefined();
    expect(screen.getByText(/Your hand is up/)).toBeInTheDocument();
  });

  it("turns nobody on when the room opens again, and leaves a raised hand up until they speak", async () => {
    await speaking();
    await silencedByLock();
    await press("Raise hand");
    stream.call.microphone.enable.mockClear();

    await lockEvent(false);

    expect(line()).toContain("The room is open.");
    expect(button("Lower hand")).toBeInTheDocument();
    expect(stream.call.microphone.enable).not.toHaveBeenCalled();
    // Every host still has the request, so this page takes nothing back by itself.
    expect(count("DELETE stage")).toBe(0);

    await press("Unmute");
    expect(stream.call.microphone.enabled).toBe(true);
    expect(button("Lower hand")).toBeNull();
  });

  it("keeps the hand of someone only a host brings on, also when they press a device in the open room", async () => {
    room.locked = true;
    await enter();
    await press("Raise hand");
    await lockEvent(false);
    room.speak = () => ok({ outcome: "raise_hand" });
    await press("Unmute");
    expect(button("Lower hand")).toBeInTheDocument();
    expect(button("Unmute")).toBeInTheDocument();
  });

  it("tells someone a host let speak in a locked room, and someone taken off it", async () => {
    room.locked = true;
    await enter();
    expect(button("Unmute")).toBeNull();
    await press("Raise hand");
    toast.mockClear();

    await rights(VOICE);
    expect(said()).toEqual(["You can speak now."]);
    expect(screen.getByText("The host has let you speak.")).toBeVisible();
    toast.mockClear();

    await rights(VIEWER);
    expect(toast).toHaveBeenCalledWith({
      title: "Your microphone and camera were turned off",
      description:
        "You can still watch. Raise your hand to ask to speak again.",
    });
  });

  it("tells someone a host silenced in an open room that they may turn it on again", async () => {
    await speaking();
    await rights(VIEWER);
    expect(toast).toHaveBeenCalledWith({
      title: "Your microphone and camera were turned off",
      description: "You can turn them on again when you’d like to speak.",
    });
    expect(button("Unmute")).toBeInTheDocument();
  });

  describe("that comes while a press waits for its answer", () => {
    const pressed = async () => {
      const speak = heldBack();
      room.speak = speak.ask;
      await enter();
      await press("Unmute");
      return speak;
    };

    it("turns nothing on when the answer comes late, though Stream still allows it", async () => {
      const speak = await pressed();
      await rights(VOICE);
      await lockEvent(true);
      await speak.reply(GRANTED);

      expect(stream.call.microphone.enable).not.toHaveBeenCalled();
      expect(stream.call.microphone.enabled).toBe(false);
      expect(line()).toBe(why);
      expect(toast).not.toHaveBeenCalled();
    });

    it("turns nothing on when Stream's word comes late", async () => {
      const speak = await pressed();
      await speak.reply(GRANTED);
      await lockEvent(true);
      await rights(VOICE);
      expect(stream.call.microphone.enable).not.toHaveBeenCalled();
    });

    it("turns off what was still starting", async () => {
      let started!: () => void;
      stream.call.microphone.enable.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => (started = resolve));
        stream.call.microphone.enabled = true;
      });
      const speak = await pressed();
      await rights(VOICE);
      await speak.reply(GRANTED);
      await lockEvent(true);
      await act(async () => started());
      expect(stream.call.microphone.enabled).toBe(false);
    });

    it("stays void when the room opens again, where a new press works by itself", async () => {
      const speak = await pressed();
      await lockEvent(true);
      await lockEvent(false);
      await press("Unmute");
      expect(count("POST speak")).toBe(2);

      await rights(VOICE);
      await speak.reply(GRANTED);
      expect(stream.call.microphone.enable).not.toHaveBeenCalled();
      await speak.reply(GRANTED);
      expect(stream.call.microphone.enabled).toBe(true);
    });

    it("stays void when the word of the lock comes after the word of the unlock", async () => {
      const reads = heldBack();
      const speak = await pressed();
      room.readLock = reads.ask;
      const reconnect = () =>
        act(async () => stream.emit("connection.changed", { online: true }));
      await reconnect();
      await reconnect();
      await rights(VOICE);
      await reads.reply({ locked: false }, 1);
      await reads.reply({ locked: true });
      await speak.reply(GRANTED);

      expect(sign()).toBe("Room open");
      expect(stream.call.microphone.enable).not.toHaveBeenCalled();
      // The next press is an ordinary one.
      await press("Unmute");
      expect(stream.call.microphone.enabled).toBe(true);
    });

    it.each([
      ["before the server is asked", null, 0],
      ["after the server asked for it", "GRANTED", 1],
    ] as const)(
      "stays void through the recording question: %s",
      async (_when, consent, asked) => {
        room.recordable = true;
        room.consent = consent;
        room.speak = refuse(409, SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED);
        let saved!: () => void;
        room.saveConsent = () => new Promise<void>((r) => (saved = r));
        await enter();
        await press("Camera");
        await press("Allow and turn on camera");
        room.speak = grant;
        await lockEvent(true);
        const question = screen.queryByRole("alertdialog");
        await lockEvent(false);
        await act(async () => saved());

        expect(room.consent).toBe("GRANTED");
        expect(stream.call.camera.enable).not.toHaveBeenCalled();
        expect(count("POST speak")).toBe(asked);
        expect(question).toBeNull();

        await press("Camera");
        expect(stream.call.camera.enabled).toBe(true);
      },
    );

    it("leaves a host free to let them speak in the locked room", async () => {
      const speak = await pressed();
      await lockEvent(true);
      await press("Raise hand");
      toast.mockClear();
      await rights(VOICE);
      expect(said()).toEqual(["You can speak now."]);
      expect(stream.call.microphone.enabled).toBe(false);

      await press("Unmute");
      expect(stream.call.microphone.enabled).toBe(true);
      await speak.reply(GRANTED);
      expect(stream.call.microphone.enabled).toBe(true);
    });
  });

  it("tells a learner nothing from a read older than the lock", async () => {
    await speaking();
    const reads = heldBack();
    room.readLock = reads.ask;
    await rights(VIEWER);
    await lockEvent(true);
    await reads.reply({ locked: false });

    expect(line()).toBe(why);
    expect(sign()).toBe("Room locked");
    expect(toast).not.toHaveBeenCalled();
  });

  it("reads the lock again after a reconnect, and gives a silence during it its reason", async () => {
    await speaking();
    await act(async () => stream.change({ callingState: "reconnecting" }));
    room.locked = true;
    await act(async () =>
      stream.change({ callingState: "joined", capabilities: VIEWER }),
    );

    expect(line()).toBe(why);
    expect(sign()).toBe("Room locked");
    expect(stream.call.get).toHaveBeenCalled();

    room.locked = false;
    await act(async () => stream.emit("connection.changed", { online: true }));
    expect(sign()).toBe("Room open");
  });

  it("never lets an older read replace what an event said", async () => {
    const replies: ((r: Reply) => void)[] = [];
    room.readLock = () => new Promise((resolve) => replies.push(resolve));
    await enter();
    // Until the lock is known nothing is offered that a moment later would change.
    expect(button("Unmute")).toBeNull();
    expect(button("Raise hand")).toBeNull();
    await lockEvent(true);
    await act(async () => replies[0](ok({ locked: false })));
    expect(sign()).toBe("Room locked");
  });

  it("ends on what is saved when two hosts' events arrive in the wrong order", async () => {
    await enter();
    room.locked = true;
    const replies: ((r: Reply) => void)[] = [];
    room.readLock = () => new Promise((resolve) => replies.push(resolve));
    const lockSays = (locked: boolean) =>
      event({ type: STAGE_QA_EVENT_TYPES.ROOM_LOCK_CHANGED, locked });

    // The room was opened and then locked, but the word of the opening comes last.
    await lockSays(true);
    await lockSays(false);
    expect(sign()).toBe("Room open");

    await act(async () => replies.at(-1)?.(ok({ locked: room.locked })));
    expect(sign()).toBe("Room locked");
    expect(button("Raise hand")).toBeInTheDocument();
  });

  it("lets them press while the lock can't be read, and reads it again by itself", async () => {
    vi.useFakeTimers();
    room.readLock = () => ({ status: 500, body: {} });
    await enter();
    expect(sign()).toBeUndefined();
    expect(button("Unmute")).toBeInTheDocument();

    room.readLock = () => ok({ locked: true });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(sign()).toBe("Room locked");
    expect(button("Raise hand")).toBeInTheDocument();
  });
});

describe("the host's lock", () => {
  const dev = person("dev", "Dev Menon", "viewer", [1]);
  const asHost = async () => {
    stream.change({ capabilities: [...VOICE, "screenshare", "mute-users"] });
    await enter("host");
  };
  const stillHeard = (ids: string[]) => () => {
    room.locked = true;
    return ok(
      roomLockAnswerSchema.parse({
        locked: true,
        changed: true,
        stillHeard: ids,
      }),
    );
  };

  it("locks at once when no learner is speaking, and unlocks at once", async () => {
    stream.change({
      participants: [
        ...stream.state.participants,
        person("co", "Chandra", "co_presenter", [1]),
        person("crew", "Sunil", "call_member", [1]),
        person("asha", "Asha Rao", "viewer"),
      ],
    });
    await asHost();
    await press("Lock room");

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(count("POST lock")).toBe(1);
    expect(sign()).toBe("Room locked");
    expect(line()).toBe("The room is locked. Learners raise a hand to speak.");

    await press("Unlock room");
    expect(room.locked).toBe(false);
    expect(sign()).toBe("Room open");
  });

  it("asks once, by name, before it cuts off someone who is speaking", async () => {
    stream.change({ participants: [...stream.state.participants, dev] });
    await asHost();
    await press("Lock room");
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "This turns off the microphone and camera of Dev Menon.",
    );
    await press("Keep it open");
    expect(count("POST lock")).toBe(0);

    await press("Lock room");
    await press("Lock the room");
    expect(count("POST lock")).toBe(1);
    expect(sign()).toBe("Room locked");
  });

  it("sends one request for two presses while it works", async () => {
    let reply!: (r: Reply) => void;
    room.setLock = () => new Promise((resolve) => (reply = resolve));
    await asHost();
    await press("Lock room");
    await press("Lock room");
    expect(button("Lock room")).toHaveAttribute("aria-busy", "true");
    expect(count("POST lock")).toBe(1);
    room.locked = true;
    await act(async () =>
      reply(ok({ locked: true, changed: true, stillHeard: [] })),
    );
    expect(button("Unlock room")).toBeInTheDocument();
  });

  it("names whoever may still be heard, and tries again", async () => {
    room.setLock = stillHeard(["dev", "gone"]);
    stream.change({
      participants: [
        ...stream.state.participants,
        { ...dev, publishedTracks: [] },
      ],
    });
    await asHost();
    await press("Lock room");
    expect(screen.getByTestId("still-heard-line")).toHaveTextContent(
      "The room is locked, but Dev Menon and A learner may still be heard.",
    );

    room.setLock = stillHeard(["dev"]);
    await press("Try again to mute them");
    expect(screen.getByTestId("still-heard-line")).toHaveTextContent(
      "but Dev Menon may still be heard.",
    );

    room.setLock = stillHeard([]);
    await press("Try again to mute them");
    expect(screen.queryByTestId("still-heard-line")).toBeNull();
    // Someone let on since the lock may speak, so it never says that everyone is muted.
    expect(toast.mock.calls).toEqual([
      [
        {
          title: "The lock is confirmed",
          description: "Anyone a host let speak since then can still be heard.",
        },
      ],
    ]);
    expect(count("POST lock")).toBe(3);
  });

  const ALL = [...VOICE, "screenshare"];
  it.each([
    ["taken off stage", "revoke", ALL, false],
    ["let speak", "grant", VOICE, false],
    ["refused a shared screen", "revoke", ["screenshare"], true],
    ["allowed a shared screen", "grant", ["screenshare"], true],
    ["announced late for their own press", "grant", undefined, true],
  ])(
    "keeps naming whoever the lock did not silence until that is settled: %s",
    async (_name, action, permissions, isNamed) => {
      room.setLock = stillHeard(["dev"]);
      await asHost();
      await press("Lock room");
      await event(
        stageChangedEventSchema.parse({
          type: STAGE_QA_EVENT_TYPES.STAGE_CHANGED,
          targetUserId: "dev",
          action,
          permissions,
        }),
      );
      expect(screen.queryByTestId("still-heard-line") !== null).toBe(isNamed);
    },
  );

  it("does not name again someone settled while the lock was on its way", async () => {
    const lock = heldBack();
    room.setLock = lock.ask;
    await asHost();
    await press("Lock room");
    await event({
      type: STAGE_QA_EVENT_TYPES.STAGE_CHANGED,
      targetUserId: "dev",
      action: "revoke",
      permissions: ALL,
    });
    room.locked = true;
    await lock.reply({
      locked: true,
      changed: true,
      stillHeard: ["dev", "farah"],
    });
    expect(screen.getByTestId("still-heard-line")).toHaveTextContent(
      "but A learner may still be heard.",
    );
  });

  describe("whose answer is lost", () => {
    const unsure =
      "The room is locked, but we couldn’t confirm that everyone is muted.";
    const lost = (isSaved: boolean) => (locked: boolean) => {
      if (isSaved) room.locked = locked;
      return Promise.reject<Reply>(new Error("offline"));
    };
    const lockedUnsure = async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      room.setLock = lost(true);
      await asHost();
      await press("Lock room");
      expect(sign()).toBe("Room locked");
      expect(screen.getByText(unsure)).toBeVisible();
      expect(toast).not.toHaveBeenCalled();
    };

    it("says it is unsure, and locks again without opening the room", async () => {
      await lockedUnsure();
      const locks: boolean[] = [];
      room.setLock = (locked) => {
        locks.push(locked);
        return stillHeard([])();
      };
      await press("Try again to mute everyone");

      expect(locks).toEqual([true]);
      expect(screen.queryByText(unsure)).toBeNull();
      expect(said()).toEqual(["The lock is confirmed"]);
      expect(sign()).toBe("Room locked");
    });

    it("stays unsure when the second try is lost too", async () => {
      await lockedUnsure();
      await press("Try again to mute everyone");
      expect(said()).toEqual(["We still couldn’t confirm the lock"]);
      expect(screen.getByText(unsure)).toBeVisible();
    });

    it("forgets it once the room is open", async () => {
      await lockedUnsure();
      await lockEvent(false);
      expect(screen.queryByText(unsure)).toBeNull();
      await lockEvent(true);
      expect(screen.queryByText(unsure)).toBeNull();
    });

    it("says the lock did not work when it was not saved", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      room.setLock = lost(false);
      await asHost();
      await press("Lock room");
      expect(said()).toEqual(["We couldn’t finish locking the room"]);
      expect(sign()).toBe("Room open");
      expect(screen.queryByText(unsure)).toBeNull();
    });

    it("is not unsure when the server refused, though another host locked it", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      room.setLock = () => {
        room.locked = true;
        return { status: 403, body: { reason: "not_host" } };
      };
      await asHost();
      await press("Lock room");
      expect(said()).toEqual(["We couldn’t finish locking the room"]);
      expect(screen.queryByText(unsure)).toBeNull();
    });
  });

  it("ends on the lock although an older read answers in between", async () => {
    const lock = heldBack();
    const reads = heldBack();
    await asHost();
    room.setLock = lock.ask;
    await press("Lock room");
    // A reconnect reads the room before the lock is saved, and the room's event never comes.
    room.readLock = reads.ask;
    await act(async () => stream.emit("connection.changed", { online: true }));
    await reads.reply({ locked: false });
    await lock.reply({ locked: true, changed: true, stillHeard: ["dev"] });
    await reads.reply({ locked: true });
    expect(sign()).toBe("Room locked");
    expect(button("Unlock room")).toBeInTheDocument();
    expect(screen.getByTestId("still-heard-line")).toBeInTheDocument();
  });

  it("keeps the lock and its warning when that older read answers last", async () => {
    const reads = heldBack();
    const lock = heldBack();
    await asHost();
    room.setLock = lock.ask;
    await press("Lock room");
    room.readLock = reads.ask;
    await act(async () => stream.emit("connection.changed", { online: true }));
    await lock.reply({ locked: true, changed: true, stillHeard: ["dev"] });
    await reads.reply({ locked: false });
    expect(sign()).toBe("Room locked");
    expect(screen.getByTestId("still-heard-line")).toBeInTheDocument();
  });

  it("follows an unlock that came after this host's lock was sent", async () => {
    const lock = heldBack();
    room.setLock = lock.ask;
    await asHost();
    await press("Lock room");
    await lockEvent(true);
    await lockEvent(false);
    await lock.reply({ locked: true, changed: true, stillHeard: ["dev"] });
    expect(sign()).toBe("Room open");
    expect(screen.queryByTestId("still-heard-line")).toBeNull();
  });

  it.each(["lower", "grant"])(
    "keeps a request when the room opens, until its owner settles it: %s",
    async (action) => {
      room.locked = true;
      await asHost();
      await act(async () =>
        stream.emit("call.permission_request", {
          user: { id: "crew", name: "Sunil" },
          permissions: VOICE,
        }),
      );
      await press("Unlock room");
      await press(/^People/);
      expect(button("Let them speak: Sunil")).toBeInTheDocument();

      await event({
        type: STAGE_QA_EVENT_TYPES.STAGE_CHANGED,
        targetUserId: "crew",
        action,
      });
      expect(button("Let them speak: Sunil")).toBeNull();
    },
  );

  it("follows another host's lock, closing its own question", async () => {
    stream.change({ participants: [...stream.state.participants, dev] });
    await asHost();
    await press("Lock room");
    await lockEvent(true);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(button("Unlock room")).toBeInTheDocument();
    expect(count("POST lock")).toBe(0);
  });

  it("reads who is on stage again when the room is locked", async () => {
    await asHost();
    await press("People");
    const before = count("GET stage");
    await lockEvent(true);
    expect(count("GET stage")).toBe(before + 1);
  });

  it("says a host may try again when the room was locked while they let someone speak", async () => {
    room.locked = true;
    await asHost();
    await act(async () =>
      stream.emit("call.permission_request", {
        user: { id: "dev", name: "Dev Menon" },
        permissions: VOICE,
      }),
    );
    await press(/^People/);
    room.stage = () => ({
      status: 409,
      body: { error: "The room changed.", reason: "room_changed" },
    });
    await press("Let them speak: Dev Menon");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Could not let them speak",
        description:
          "The room was locked at the same moment. Press Let them speak once more.",
      }),
    );
    expect(button("Let them speak: Dev Menon")).toBeInTheDocument();
  });

  it("names a request to share a screen as one", async () => {
    await asHost();
    await act(async () =>
      stream.emit("call.permission_request", {
        user: { id: "dev", name: "Dev Menon" },
        permissions: ["screenshare"],
      }),
    );
    await press(/^People/);
    expect(button("Let them share: Dev Menon")).toBeInTheDocument();
  });
});

describe("rooms that are not a class", () => {
  it.each(["WEBINAR", "CONSULTATION"])(
    "has no lock and asks for none: %s",
    async (appointmentType) => {
      stream.change({ appointmentType });
      const { unmount } = await enter();
      expect(sign()).toBeUndefined();
      if (appointmentType === "WEBINAR") {
        expect(button("Raise hand")).toBeInTheDocument();
        expect(button("Unmute")).toBeNull();
      }
      unmount();
      await enter("host");
      expect(button("Lock room")).toBeNull();
      expect(sent.filter((route) => /lock|speak/.test(route))).toEqual([]);
    },
  );
});

describe("a co-host's Start button in a class that was moved", () => {
  const HOUR = 3_600_000;
  const at = (fromNow: number) => new Date(Date.now() + fromNow).toISOString();
  const enterWaiting = async (onStream: string, startsLiveFrom: string) => {
    stream.change({ isLive: false, sessionStartsAt: onStream });
    render(
      <MeetingRoom
        onRejoin={() => {}}
        role="host"
        startsLiveFrom={startsLiveFrom}
      />,
    );
    await act(async () => undefined);
  };

  it("is there from the new, earlier start, whatever Stream still says", async () => {
    await enterWaiting(at(HOUR), at(-60_000));
    expect(button("Start the class")).toBeEnabled();
  });

  it("waits for the new, later start and names it", async () => {
    const start = at(HOUR);
    await enterWaiting(at(-60_000), start);
    expect(button("Start the class")).toBeNull();
    expect(screen.getByTestId("backstage-banner")).toHaveTextContent(
      `before ${formatTimeOfDay(new Date(start), null)}. You can start it from then.`,
    );
  });
});

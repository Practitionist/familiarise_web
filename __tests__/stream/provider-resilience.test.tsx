/**
 * StreamProviderImpl keeps the chat surface up through reconnects: a recovered
 * connect clears the failure, a dropped socket is a grace window rather than an
 * instant disconnect, and overlapping connects never downgrade a live client.
 * Chat connects only once a chat surface has mounted; video does not wait for it.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Handler = (event: { type: string; online?: boolean }) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const USER = vi.hoisted(() => ({
  id: "u1",
  name: "U One",
  image: null,
  role: "LEARNER",
}));
const mockUserData = vi.hoisted(() => ({
  current: { userDetails: { ...USER } },
}));

const mockChat = vi.hoisted(() => ({
  userID: undefined as string | undefined,
  wsConnection: null as { isHealthy: boolean; isConnecting?: boolean } | null,
  wsFallback: undefined,
  _hasConnectionID: () => mockChat.wsConnection?.isHealthy === true,
  connectUser: vi.fn(),
  openConnection: vi.fn(),
  listeners: new Set<Handler>(),
  on(handler: Handler) {
    mockChat.listeners.add(handler);
    return { unsubscribe: () => mockChat.listeners.delete(handler) };
  },
  emit(event: { type: string; online?: boolean }) {
    mockChat.listeners.forEach((h) => h(event));
  },
}));

const videoConnects: Array<ReturnType<typeof deferred<void>>> = vi.hoisted(
  () => [],
);
const mockVideoCtor = vi.hoisted(() => vi.fn());

vi.mock("stream-chat", () => ({
  StreamChat: { getInstance: () => mockChat },
}));
vi.mock("@stream-io/video-react-sdk", () => ({
  StreamVideoClient: class {
    streamClient = {
      wsConnection: { isHealthy: true, isConnecting: false },
      _hasConnectionID: () => true,
      openConnection: vi.fn(),
    };
    constructor() {
      mockVideoCtor();
    }
    connectUser = vi.fn(() => {
      const d = deferred<void>();
      videoConnects.push(d);
      return d.promise;
    });
    disconnectUser = vi.fn(() => Promise.resolve());
    on = vi.fn(() => () => undefined);
  },
}));
vi.mock("../../actions/stream/chat/stream.action", () => ({
  chatTokenProvider: vi.fn(() => Promise.resolve({ ok: true, data: "tok" })),
  tokenProvider: vi.fn(() => Promise.resolve({ ok: true, data: "tok" })),
}));
vi.mock("../../actions/stream/chat/user.action", () => ({
  upsertUserToStream: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../hooks/useUserData", () => ({
  useUserData: () => ({
    userDetails: mockUserData.current.userDetails,
    isLoading: false,
    failure: null,
    retry: vi.fn(),
  }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } }, isPending: false }),
}));
vi.mock("../../lib/user", () => ({ mapRoleToStream: () => "user" }));
vi.mock("../../components/stream/StreamInitialTokens", () => ({
  useStreamInitialTokens: () => null,
}));
vi.mock("../../components/chat/ChatLayout", () => ({ ChatLayout: () => null }));
vi.mock("../../components/chat/ChatContainer", () => ({
  ChatContainer: () => null,
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  getStreamConnectionSnapshot,
  requestStreamChat,
  resetStreamConnection,
} from "@/lib/stream/connection-store";
import {
  setCurrentStreamUserId,
  setGlobalChatClient,
  setGlobalVideoClient,
} from "@/lib/stream/disconnect";
import { AppointmentChatSheet } from "@/components/appointments/detail/AppointmentChatSheet";
import { ChatSurface } from "@/components/chat/ChatSurface";

type ProviderModule = typeof import("@/providers/StreamProviderImpl");
let Provider: ProviderModule["default"];

beforeAll(async () => {
  process.env.NEXT_PUBLIC_STREAM_API_KEY = "test-key";
  Provider = (await import("@/providers/StreamProviderImpl")).default;
});

beforeEach(() => {
  vi.useFakeTimers();
  mockChat.userID = undefined;
  mockChat.wsConnection = null;
  mockChat.listeners.clear();
  mockChat.connectUser.mockReset();
  mockChat.openConnection.mockReset();
  videoConnects.length = 0;
  mockVideoCtor.mockReset();
  mockUserData.current = { userDetails: { ...USER } };
  setGlobalChatClient(null);
  setGlobalVideoClient(null);
  setCurrentStreamUserId(null);
  resetStreamConnection();
  requestStreamChat();
});

afterEach(() => {
  vi.useRealTimers();
});

const succeedChatConnect = () =>
  mockChat.connectUser.mockImplementation(async () => {
    mockChat.userID = USER.id;
    mockChat.wsConnection = { isHealthy: true };
  });

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function settleVideoConnects() {
  await act(async () => {
    videoConnects.forEach((d) => d.resolve());
    await Promise.resolve();
  });
}

describe("a successful connect after a failure", () => {
  it("clears the failure the failed attempt set", async () => {
    // The first attempt fails, every later one connects.
    mockChat.connectUser.mockRejectedValueOnce(new Error("socket hung up"));
    mockChat.connectUser.mockImplementation(async () => {
      mockChat.userID = USER.id;
      mockChat.wsConnection = { isHealthy: true };
    });

    render(<Provider userId="u1" />);
    await advance(10);
    await settleVideoConnects();
    expect(getStreamConnectionSnapshot().failure?.kind).toBe("retryable");

    await advance(2_100);
    await settleVideoConnects();
    expect(getStreamConnectionSnapshot().chatConnected).toBe(true);
    expect(getStreamConnectionSnapshot().failure).toBeNull();
  });
});

describe("a consent refusal on a chat-only mount", () => {
  it("keeps the consent failure after the run settles", async () => {
    const { upsertUserToStream } =
      (await import("../../actions/stream/chat/user.action")) as unknown as {
        upsertUserToStream: Mock;
      };
    upsertUserToStream.mockResolvedValueOnce({ refused: "consent" });
    mockUserData.current = { userDetails: { ...USER, id: "u-consent" } };

    render(<Provider userId="u-consent" enableVideo={false} />);
    await advance(10);
    await advance(5_000);

    expect(getStreamConnectionSnapshot().failure?.kind).toBe("consent");
    expect(mockChat.connectUser).not.toHaveBeenCalled();
  });
});

describe("a dropped chat socket", () => {
  async function connected() {
    succeedChatConnect();
    render(<Provider userId="u1" />);
    await advance(10);
    await settleVideoConnects();
    expect(getStreamConnectionSnapshot().chatConnected).toBe(true);
  }

  it("stays a reconnect for the whole grace window, then counts as down", async () => {
    await connected();
    mockChat.openConnection.mockRejectedValue(new Error("offline"));

    mockChat.wsConnection = { isHealthy: false };
    act(() => mockChat.emit({ type: "connection.changed", online: false }));
    expect(getStreamConnectionSnapshot().chatReconnecting).toBe(true);

    await advance(14_000);
    const mid = getStreamConnectionSnapshot();
    expect(mid.chatReconnecting).toBe(true);
    expect(mid.failure).toBeNull();

    await advance(1_500);
    expect(getStreamConnectionSnapshot().chatReconnecting).toBe(false);
  });

  it("clears the reconnecting state when the SDK recovers in time", async () => {
    await connected();

    act(() => mockChat.emit({ type: "connection.changed", online: false }));
    await advance(3_000);
    act(() => mockChat.emit({ type: "connection.changed", online: true }));

    const snapshot = getStreamConnectionSnapshot();
    expect(snapshot.chatReconnecting).toBe(false);
    expect(snapshot.chatConnected).toBe(true);
  });
});

describe("overlapping connects", () => {
  it("never replace a live chat client with null", async () => {
    const chatConnect = deferred<void>();
    mockChat.connectUser.mockImplementation(async () => {
      await chatConnect.promise;
      mockChat.userID = USER.id;
      mockChat.wsConnection = { isHealthy: true };
    });

    const view = render(<Provider userId="u1" />);
    await advance(10);

    // A same-user profile refresh re-runs the connect while the first is in flight.
    mockUserData.current = { userDetails: { ...USER } };
    view.rerender(<Provider userId="u1" />);
    await advance(10);

    await act(async () => {
      chatConnect.resolve();
      await Promise.resolve();
    });
    await settleVideoConnects();
    await advance(10);
    await settleVideoConnects();

    expect(getStreamConnectionSnapshot().clients?.chat).toBe(mockChat);
    expect(mockChat.connectUser).toHaveBeenCalledTimes(1);
    expect(mockVideoCtor).toHaveBeenCalledTimes(1);
  });
});

describe("chat on demand", () => {
  beforeEach(() => {
    resetStreamConnection();
    succeedChatConnect();
  });

  async function pageWithoutChat() {
    const view = render(<Provider userId="u1" />);
    await advance(10);
    await settleVideoConnects();
    await advance(10_000);
    return view;
  }

  it("connects video and never chat on a page with no chat surface", async () => {
    await pageWithoutChat();

    const { videoConnected, chatConnected } = getStreamConnectionSnapshot();
    expect(videoConnected).toBe(true);
    expect(chatConnected).toBe(false);
    expect(mockChat.connectUser).not.toHaveBeenCalled();
  });

  it("connects chat when a surface mounts, and leaves the live video client alone", async () => {
    const view = await pageWithoutChat();
    const video = getStreamConnectionSnapshot().clients?.video;

    view.rerender(
      <>
        <Provider userId="u1" />
        <ChatSurface />
      </>,
    );
    await advance(10);

    expect(mockChat.connectUser).toHaveBeenCalledTimes(1);
    expect(getStreamConnectionSnapshot().chatConnected).toBe(true);
    expect(getStreamConnectionSnapshot().clients?.video).toBe(video);
    expect(video?.disconnectUser).not.toHaveBeenCalled();
    expect(mockVideoCtor).toHaveBeenCalledTimes(1);
  });

  it("connects chat from the appointment's chat sheet", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Provider userId="u1" />
        <AppointmentChatSheet
          target={{
            title: "Chat with Liam",
            messagesHref: "/messages",
            kind: "dm",
            counterpartyUserId: "liam",
            appointmentId: "apt-1",
          }}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await advance(10);
    await settleVideoConnects();

    expect(mockChat.connectUser).toHaveBeenCalledTimes(1);
  });

  it("opens no socket again when sign-out clears the request", async () => {
    requestStreamChat();
    await pageWithoutChat();
    expect(mockChat.connectUser).toHaveBeenCalledTimes(1);

    mockChat.userID = undefined;
    mockChat.wsConnection = null;
    setGlobalChatClient(null);
    setGlobalVideoClient(null);
    setCurrentStreamUserId(null);
    act(() => resetStreamConnection());
    await advance(10_000);

    expect(getStreamConnectionSnapshot().chatWanted).toBe(false);
    expect(mockChat.connectUser).toHaveBeenCalledTimes(1);
    expect(mockVideoCtor).toHaveBeenCalledTimes(1);
  });
});

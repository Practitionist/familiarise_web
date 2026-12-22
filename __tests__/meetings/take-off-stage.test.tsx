/**
 * @jest-environment jsdom
 *
 * "Take off stage" in the People tab, what it sends, and what the learner sees.
 */
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import {
  STAGE_QA_EVENT_TYPES,
  stageRequestSchema,
} from "@/lib/meetings/stage-qa";

const toast = jest.fn();
jest.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

type Listener = (event: unknown) => void;
const mockListeners = new Map<string, Listener>();
const mockCall = {
  id: "call-1",
  on: (name: string, listener: Listener) => {
    mockListeners.set(name, listener);
    return () => mockListeners.delete(name);
  },
};
interface Person {
  userId: string;
  name: string;
  roles: string[];
  publishedTracks: number[];
}
const mockRoom: { people: Person[]; capabilities: string[] } = {
  people: [],
  capabilities: [],
};
jest.mock("@stream-io/video-react-sdk", () => ({
  OwnCapability: { SEND_AUDIO: "send-audio", SEND_VIDEO: "send-video" },
  useCall: () => mockCall,
  useCallStateHooks: () => ({
    useParticipants: () => mockRoom.people,
    useLocalParticipant: () => ({ userId: "host-1" }),
    useOwnCapabilities: () => mockRoom.capabilities,
    useIsCallLive: () => true,
    useCallSettings: () => ({ backstage: { enabled: true } }),
  }),
}));

import { AttendeeModeration } from "@/app/meetings/[id]/components/AttendeeModeration";
import { StageControls } from "@/app/meetings/[id]/components/StageControls";

const person = (
  userId: string,
  name: string,
  role: string,
  publishedTracks: number[] = [],
): Person => ({ userId, name, roles: ["user", role], publishedTracks });

// jsdom has no Response; the component reads only these two members.
const json = (body: unknown, { status = 200 } = {}) =>
  ({ ok: status < 400, json: async () => body }) as Response;

/** The user ids the server's list holds, and how it answers the next revoke. */
let holders: string[] = [];
let answerRevoke: () => Promise<Response>;
const posted: unknown[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  mockListeners.clear();
  posted.length = 0;
  holders = [];
  answerRevoke = async () => {
    holders = [];
    return json({ updated: true });
  };
  mockRoom.capabilities = [];
  mockRoom.people = [
    person("host-1", "Hannah", "host", [1]),
    person("cohost-1", "Chandra", "co_presenter", [1]),
    person("speaker-1", "Sunil", "call_member", [1]),
    person("muted-1", "Asha", "viewer"),
    person("silent-1", "Bilal", "viewer"),
  ];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    expect(url).toBe("/api/meetings/call-1/stage");
    if (init?.method !== "POST") return json({ userIds: holders });
    posted.push(JSON.parse(String(init.body)));
    return answerRevoke();
  }) as unknown as typeof fetch;
});

beforeAll(() => {
  window.matchMedia = (query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  });
});

const button = (name: string) =>
  screen.queryByRole("button", { name: `Take off stage: ${name}` });

it("offers the control only for a learner on stage, muted or not, and never for the people who run the room", async () => {
  holders = ["muted-1", "cohost-1"];
  mockRoom.people.push(person("talker-1", "Divya", "viewer", [1]));

  render(<AttendeeModeration eventTitle="Intro to SIPs" />);

  await waitFor(() => expect(button("Asha")).toBeInTheDocument());
  // Already publishing, though the server's list does not name them.
  expect(button("Divya")).toBeInTheDocument();
  for (const name of ["Bilal", "Hannah", "Chandra", "Sunil"]) {
    expect(button(name)).toBeNull();
  }
});

it("shows the control as soon as another host brings a learner on stage", async () => {
  render(<AttendeeModeration eventTitle="Intro to SIPs" />);
  await act(async () => undefined);
  expect(button("Bilal")).toBeNull();

  holders = ["silent-1"];
  await act(async () => {
    mockListeners.get("custom")?.({
      custom: { type: STAGE_QA_EVENT_TYPES.STAGE_CHANGED },
    });
  });

  await waitFor(() => expect(button("Bilal")).toBeInTheDocument());
});

it("sends a full revoke the route accepts, waits, and drops the control once it lands", async () => {
  holders = ["muted-1"];
  let land!: (response: Response) => void;
  answerRevoke = () =>
    new Promise((resolve) => {
      land = (response) => {
        holders = [];
        resolve(response);
      };
    });
  render(<AttendeeModeration eventTitle="Intro to SIPs" />);
  await waitFor(() => expect(button("Asha")).toBeInTheDocument());

  fireEvent.click(button("Asha")!);
  expect(button("Asha")).toBeDisabled();
  expect(button("Asha")).toHaveAttribute("aria-busy", "true");
  fireEvent.click(button("Asha")!);
  await act(async () => land(json({ updated: true })));

  expect(posted).toHaveLength(1);
  expect(stageRequestSchema.parse(posted[0])).toEqual({
    targetUserId: "muted-1",
    action: "revoke",
  });
  await waitFor(() => expect(button("Asha")).toBeNull());
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Asha is off the stage" }),
  );
});

it("says why it failed and keeps the control", async () => {
  holders = ["muted-1"];
  answerRevoke = async () =>
    json({ error: "Video is temporarily unavailable." }, { status: 503 });
  render(<AttendeeModeration eventTitle="Intro to SIPs" />);
  await waitFor(() => expect(button("Asha")).toBeInTheDocument());

  await act(async () => {
    fireEvent.click(button("Asha")!);
  });

  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Could not take Asha off the stage",
      description: "Video is temporarily unavailable.",
      variant: "destructive",
    }),
  );
  expect(button("Asha")).toBeEnabled();
});

it("tells the learner they are off the stage once, and lets them ask again", () => {
  const learner = <StageControls appointmentType="WEBINAR" isHost={false} />;
  const { rerender } = render(learner);
  // Arriving as a viewer is not being taken off.
  expect(toast).not.toHaveBeenCalled();

  mockRoom.capabilities = ["send-audio", "send-video"];
  rerender(<StageControls appointmentType="WEBINAR" isHost={false} />);
  expect(screen.queryByTestId("raise-hand-button")).toBeNull();

  mockRoom.capabilities = [];
  rerender(<StageControls appointmentType="WEBINAR" isHost={false} />);
  rerender(<StageControls appointmentType="WEBINAR" isHost={false} />);

  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "You're off the stage" }),
  );
  expect(screen.getByTestId("raise-hand-button")).toBeInTheDocument();
});

/**
 * A side bar of fixed-width tiles leaves no room for the speaker on a phone, and a
 * webinar's silent viewers must not push the host out of sight.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const viewport = vi.hoisted(() => ({ wide: true }));
const room = vi.hoisted(() => ({ sharing: false }));
vi.mock("@/hooks/use-media-query", () => ({
  useIsDesktop: () => viewport.wide,
}));
vi.mock("@stream-io/video-react-sdk", async () => {
  const actual = await vi.importActual<
    typeof import("@stream-io/video-react-sdk")
  >("@stream-io/video-react-sdk");
  const filtered = (filter: unknown) => (filter ? " filtered" : " everyone");
  return {
    ...actual,
    useCallStateHooks: () => ({
      useHasOngoingScreenShare: () => room.sharing,
    }),
    PaginatedGridLayout: ({ filterParticipants }: Record<string, unknown>) => (
      <p>grid{filtered(filterParticipants)}</p>
    ),
    SpeakerLayout: ({
      participantsBarPosition,
      filterParticipants,
    }: Record<string, unknown>) => (
      <p>
        bar {String(participantsBarPosition)}
        {filtered(filterParticipants)}
      </p>
    ),
  };
});

import { SfuModels } from "@stream-io/video-react-sdk";

import {
  CallLayout,
  canBeSeenOrHeard,
} from "@/app/meetings/[id]/components/CallLayout";

describe("the layout", () => {
  it.each([
    ["speaker", true, false, true, "bar right filtered"],
    ["speaker", false, false, true, "bar bottom filtered"],
    ["speaker", true, false, false, "bar bottom everyone"],
    ["speaker", true, true, false, "bar right everyone"],
    ["grid", true, false, true, "grid filtered"],
    ["grid", false, false, false, "grid everyone"],
    ["grid", true, true, true, "bar right filtered"],
  ] as const)(
    "%s, wide %s, sharing %s, group %s",
    (layout, wide, sharing, isGroup, shown) => {
      viewport.wide = wide;
      room.sharing = sharing;
      render(<CallLayout layout={layout} isGroup={isGroup} />);

      expect(screen.getByText(shown)).toBeInTheDocument();
    },
  );
});

describe("who gets a tile in a webinar or class", () => {
  const person = (
    roles: string[],
    publishedTracks: SfuModels.TrackType[] = [],
  ) =>
    ({ roles, publishedTracks }) as unknown as Parameters<
      typeof canBeSeenOrHeard
    >[0];

  it("is whoever can be seen or heard, and whoever runs the room", () => {
    const { AUDIO, VIDEO, SCREEN_SHARE } = SfuModels.TrackType;
    expect(canBeSeenOrHeard(person(["viewer"]))).toBe(false);
    for (const track of [AUDIO, VIDEO, SCREEN_SHARE]) {
      expect(canBeSeenOrHeard(person(["viewer"], [track]))).toBe(true);
    }
    expect(canBeSeenOrHeard(person(["host"]))).toBe(true);
    expect(canBeSeenOrHeard(person(["co_presenter"]))).toBe(true);
  });
});

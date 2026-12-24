/** A side bar of fixed-width tiles leaves no room for the speaker on a phone. */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const viewport = vi.hoisted(() => ({ wide: true }));
vi.mock("@/hooks/use-media-query", () => ({
  useIsDesktop: () => viewport.wide,
}));
vi.mock("@stream-io/video-react-sdk", () => ({
  PaginatedGridLayout: () => <p>grid</p>,
  SpeakerLayout: ({ participantsBarPosition }: Record<string, string>) => (
    <p>bar {participantsBarPosition}</p>
  ),
}));

import { CallLayout } from "@/app/meetings/[id]/components/CallLayout";

describe("the speaker layout", () => {
  it.each([
    ["speaker-left", true, "bar right"],
    ["speaker-right", true, "bar left"],
    ["speaker-left", false, "bar bottom"],
    ["speaker-right", false, "bar bottom"],
    ["grid", false, "grid"],
  ] as const)("%s on a wide screen: %s", (layout, wide, shown) => {
    viewport.wide = wide;
    render(<CallLayout layout={layout} />);

    expect(screen.getByText(shown)).toBeInTheDocument();
  });
});

/**
 * The re-time dialog picks the new start on the host's own calendar with the
 * 24-hour rule, and forgets a half-made pick when it closes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("../../lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kathmandu", own: true }),
}));

let mockMovesLeft: number | undefined;
let mockReadFails = vi.hoisted(() => false);
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data:
      mockMovesLeft === undefined ? undefined : { movesLeft: mockMovesLeft },
    isPending: mockMovesLeft === undefined && !mockReadFails,
    isError: mockReadFails,
  }),
}));

const pickerProps: Array<Record<string, unknown>> = vi.hoisted(() => []);
vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: (props: {
    onChange: (value: { startsAt: string; endsAt: string } | null) => void;
  }) => {
    pickerProps.push(props);
    return (
      <button
        type="button"
        onClick={() =>
          props.onChange({
            startsAt: "2099-12-10T06:00:00.000Z",
            endsAt: "2099-12-10T07:30:00.000Z",
          })
        }
      >
        pick a time
      </button>
    );
  },
}));

import { RetimeDialog } from "../../components/appointments/RetimeDialog";

describe("RetimeDialog", () => {
  const props = {
    onConfirm: vi.fn(async () => true),
    onCancel: vi.fn(),
    title: "Pitch clinic",
    consultantId: "profile-1",
    sessionMinutes: 90,
    appointmentId: "apt-1",
  };

  beforeEach(() => {
    pickerProps.length = 0;
    mockMovesLeft = 2;
    mockReadFails = false;
    vi.clearAllMocks();
  });

  it("asks the picker for a re-time on the host's calendar in their zone", () => {
    render(<RetimeDialog {...props} isOpen />);
    expect(pickerProps.at(-1)).toMatchObject({
      consultantId: "profile-1",
      zone: "Asia/Kathmandu",
      sessionMinutes: 90,
      purpose: "retime",
      audience: "host",
      theme: "light",
      value: null,
    });
    expect(screen.getByRole("button", { name: "Move webinar" })).toBeDisabled();
  });

  it("moves to the picked start", () => {
    render(<RetimeDialog {...props} isOpen />);
    fireEvent.click(screen.getByRole("button", { name: "pick a time" }));
    fireEvent.click(screen.getByRole("button", { name: "Move webinar" }));
    expect(props.onConfirm).toHaveBeenCalledWith("2099-12-10T06:00:00.000Z");
  });

  it("after two moves offers no new date, and points to Cancel", () => {
    mockMovesLeft = 0;
    render(<RetimeDialog {...props} isOpen />);
    expect(screen.getByText(/already moved twice/)).toBeInTheDocument();
    expect(screen.getAllByText("Cancel booking")).not.toHaveLength(0);
    expect(pickerProps).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Move webinar" })).toBeNull();
  });

  it("says when the next move is the last one", () => {
    mockMovesLeft = 1;
    render(<RetimeDialog {...props} isOpen />);
    expect(screen.getByText(/last time you can move it/)).toBeInTheDocument();
  });

  it("still lets the host move when the count can't be read: the server decides", () => {
    mockMovesLeft = undefined;
    mockReadFails = true;
    render(<RetimeDialog {...props} isOpen />);
    expect(pickerProps.at(-1)).toMatchObject({ purpose: "retime" });
  });

  it("forgets the pick when closed", () => {
    const { rerender } = render(<RetimeDialog {...props} isOpen />);
    fireEvent.click(screen.getByRole("button", { name: "pick a time" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep the date" }));
    expect(props.onCancel).toHaveBeenCalled();
    rerender(<RetimeDialog {...props} isOpen={false} />);
    rerender(<RetimeDialog {...props} isOpen />);
    expect(pickerProps.at(-1)).toMatchObject({ value: null });
  });
});

/**
 * An appointment row is not itself a control: its title opens the booking, and
 * the join button and the actions menu stand beside it, each named by booking.
 */
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

import { AppointmentRow } from "@/components/appointments/AppointmentRow";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { AppointmentVM } from "@/lib/appointments/view-model";

const vm = (id: string, title: string) =>
  ({
    id,
    appointmentId: id,
    kind: "CLASS",
    title,
    counterpart: { name: "Learners", image: null, audience: true },
    status: "SCHEDULED",
    bucket: "upcoming",
    needsActionReason: null,
    nextAt: new Date("2031-03-03T10:00:00Z"),
    occurrences: [],
    group: null,
    meta: null,
    collaborators: [],
    collaboratorRole: null,
    raw: {},
  }) as unknown as AppointmentVM;

const onOpen = vi.fn();
function show(
  primary: ReturnType<AppointmentActionAdapter["primaryAction"]>,
  rows = [vm("a1", "Career chat")],
) {
  onOpen.mockReset();
  const adapter = {
    role: "consultant",
    detailHref: () => null,
    primaryAction: () => primary,
    overflowItems: () => [
      { key: "cancel", label: "Cancel booking", onClick: vi.fn() },
    ],
    renderDialogs: () => null,
  } as unknown as AppointmentActionAdapter;
  return render(
    <>
      {rows.map((row) => (
        <AppointmentRow
          key={row.id}
          vm={row}
          adapter={adapter}
          viewerZone={{ zone: "UTC", own: true }}
          onOpen={onOpen}
        />
      ))}
    </>,
  );
}
const names = () =>
  screen
    .getAllByRole("button")
    .map((b) => b.getAttribute("aria-label") ?? b.textContent);

it("nests no control in another, and opens the booking from its title", () => {
  const { container } = show({ kind: "view", label: "View" });
  for (const control of screen.getAllByRole("button")) {
    expect(control.querySelector("button, a, [role=button]")).toBeNull();
  }
  expect(container.querySelector("div[role=button], div[tabindex]")).toBeNull();
  expect(names()).toEqual(["Career chat", "More actions for Career chat"]);
  fireEvent.click(screen.getByRole("button", { name: "Career chat" }));
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("names each control by its booking when several are listed", () => {
  show({ kind: "join", label: "Join", onClick: vi.fn() }, [
    vm("a1", "Career chat"),
    vm("a2", "Mock interview"),
  ]);
  expect(
    screen.getByRole("button", { name: "Join Mock interview" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "More actions for Mock interview" }),
  ).toBeInTheDocument();
});

it("the actions menu opens on Enter without opening the booking", () => {
  show({ kind: "view", label: "View" });
  fireEvent.keyDown(
    screen.getByRole("button", { name: "More actions for Career chat" }),
    { key: "Enter" },
  );
  expect(
    screen.getByRole("menuitem", { name: "Cancel booking" }),
  ).toBeInTheDocument();
  expect(onOpen).not.toHaveBeenCalled();
});

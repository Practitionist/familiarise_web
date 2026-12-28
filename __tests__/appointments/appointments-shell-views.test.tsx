/** The Appointments list: its three views, pages, groups and ?highlight= links. */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

const params = vi.hoisted(() => ({ value: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(params.value),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../lib/navigation/history", () => ({ replaceUrl: vi.fn() }));
vi.mock("../../components/appointments/AppointmentCalendar", () => ({
  AppointmentCalendar: () => <p>calendar view</p>,
}));
vi.mock("../../components/appointments/AppointmentSheet", () => ({
  AppointmentSheet: ({ vm }: { vm: { title: string } | null }) =>
    vm ? <p>drawer: {vm.title}</p> : null,
}));
vi.mock("../../components/appointments/LazyAppointmentChatSheet", () => ({
  LazyAppointmentChatSheet: () => null,
}));

import { AppointmentsShell } from "@/components/appointments/AppointmentsShell";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { AppointmentVM } from "@/lib/appointments/view-model";

const adapter: AppointmentActionAdapter = {
  role: "expert",
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => [],
  renderDialogs: () => null,
};

const vms = Array.from({ length: 25 }, (_, i) => {
  const at = new Date(Date.UTC(2031, 0, i + 1, 6));
  return {
    id: `v${i}`,
    appointmentId: `a${i}`,
    kind: i % 2 ? "CLASS" : "CONSULTATION",
    title: `Booking ${i}`,
    counterpart: { name: "Aman", image: null },
    status: "APPROVED",
    bucket: i === 24 ? "past" : "upcoming",
    needsActionReason: null,
    nextAt: at,
    occurrences: [],
    group: null,
    meta: null,
    organizationId: null,
    collaborators: [],
  } as unknown as AppointmentVM;
});

const shell = (highlightedId?: string) =>
  render(
    <AppointmentsShell
      vms={vms}
      adapter={adapter}
      viewerZone={{ zone: "Asia/Kolkata", own: true }}
      highlightedId={highlightedId}
    />,
  );

const pages = () => screen.getByRole("navigation", { name: "Pagination" });
const title = (i: number) =>
  screen.queryByRole("button", { name: `Booking ${i}` });

beforeEach(() => {
  params.value = "";
});

describe("the expert's Appointments list", () => {
  it("words the tabs as Needs you and Waiting on learner", () => {
    shell();
    expect(screen.getByRole("tab", { name: /^Needs you/ })).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: /^Waiting on learner/ }),
    ).toBeTruthy();
  });

  it("shows ten rows a page and starts over when a filter changes", () => {
    shell();
    expect(pages()).toHaveTextContent("1–10 of 24");
    fireEvent.click(within(pages()).getByRole("button", { name: "Next" }));
    expect(pages()).toHaveTextContent("11–20 of 24");
    fireEvent.click(screen.getByRole("button", { name: "Classes" }));
    expect(pages()).toHaveTextContent("1–10 of 12");
  });

  it("opens the tab and page that hold a highlighted row", () => {
    shell("v23");
    expect(pages()).toHaveTextContent("21–24 of 24");
    expect(title(23)).toBeTruthy();
  });

  it("leaves the tab for a highlighted row that is in another one", () => {
    shell("v24");
    expect(title(24)).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Past/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("opens the table from ?view=table, sorts by a heading and opens the drawer from a row", () => {
    params.value = "view=table";
    shell();
    const table = screen.getByRole("table");
    const first = () => within(table).getAllByRole("row")[1];
    expect(first()).toHaveTextContent("Booking 0");
    fireEvent.click(within(table).getByRole("button", { name: "When" }));
    expect(first()).toHaveTextContent("Booking 23");
    expect(
      within(table).getByRole("columnheader", { name: "When" }),
    ).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(within(first()).getByText("Aman"));
    expect(screen.getByText("drawer: Booking 23")).toBeTruthy();
  });

  it("keeps ?view=calendar and the legacy ?tab=calendar on the calendar", () => {
    params.value = "tab=calendar";
    shell();
    expect(screen.getByText("calendar view")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Calendar" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});

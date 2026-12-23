/** Manage timings opened by the class editor can be put off; it then leads back to the offerings list. */
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
}));
vi.mock("../../lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("../../components/scheduling/ClassPatternScheduler", () => ({
  ClassPatternScheduler: () => <p>weekly pattern</p>,
}));
vi.mock("../../components/scheduling/TimePicker", () => ({
  TimePicker: () => <p>calendar</p>,
}));

import { ManageTimingsClient } from "../../app/dashboard/consultant/[consultantId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient";

window.matchMedia = (() => ({
  matches: true,
})) as unknown as typeof window.matchMedia;

const page = (laterHref?: string) =>
  render(
    <ManageTimingsClient
      subject={{
        eventType: "class",
        eventId: "cls-1",
        expertProfileId: "ep-1",
      }}
      backHref="/list"
      title="Spanish B1"
      laterHref={laterHref}
    />,
  );

it("offers Do this later after the editor, and says what learners see meanwhile", () => {
  page("/offerings");
  expect(screen.getByText("weekly pattern")).toBeTruthy();
  expect(screen.getByText(/enrol once every session has a time/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Do this later" }));
  expect(push).toHaveBeenCalledWith("/offerings");
});

it("has no such button when opened from anywhere else", () => {
  page();
  expect(screen.queryByRole("button", { name: "Do this later" })).toBeNull();
});

/**
 * An organisation's new webinar is published with its time or not at all: no organisation
 * page opens a saved draft again, so the form offers none, and only times the expert has
 * published are offered. An expert's own form still has a draft and every hour.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams("expertId=exp_1"),
}));
vi.mock("@/lib/auth-client", async (original) => ({
  ...(await original<typeof import("@/lib/auth-client")>()),
  useSession: () => ({ data: null }),
}));
vi.mock("@/components/scheduling/SingleTimePicker", async (original) => ({
  ...(await original<
    typeof import("@/components/scheduling/SingleTimePicker")
  >()),
  SingleTimePicker: (props: { ownHoursOnly?: boolean }) =>
    props.ownHoursOnly ? "published hours only" : "any hour",
}));

import { NewOrgOfferingClient } from "@/app/dashboard/organization/[orgId]/catalog/[type]/new/NewOrgOfferingClient";
import { OfferingEditorContainer } from "@/components/offerings/editor/OfferingEditorContainer";
import { optionsForDay } from "@/lib/scheduling/single-session-options";

const open = (page: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      {page}
    </QueryClientProvider>,
  );
const button = (name: string) => screen.queryByRole("button", { name });

class NoResizeObserver {
  observe = () => undefined;
  unobserve = () => undefined;
  disconnect = () => undefined;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", NoResizeObserver);
  vi.stubGlobal("fetch", async () => Response.json({}));
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

it("a new webinar of an organisation can only be published, at a time the expert has published", () => {
  open(<NewOrgOfferingClient orgId="org_1" type="webinar" />);

  expect(button("Publish")).toBeDisabled();
  expect(screen.getByRole("status").textContent).toMatch(
    /before publishing\.$/,
  );
  expect(button("Save draft")).toBeNull();
  expect(screen.getByText("published hours only")).toBeInTheDocument();
});

it("a new class of an organisation asks for no session time; its times are set on the next page", () => {
  open(<NewOrgOfferingClient orgId="org_1" type="class" />);

  expect(screen.queryByText("First session")).toBeNull();
  expect(button("Publish")).toBeEnabled();
  expect(button("Save draft")).toBeNull();
});

it("an expert's own new webinar can be kept as a draft, at any hour", () => {
  open(<OfferingEditorContainer type="webinar" expertId="exp_1" />);

  expect(button("Save draft")).toBeEnabled();
  expect(screen.getByText("any hour")).toBeInTheDocument();
});

it("an expert's own new class asks for no session time and can be published", () => {
  open(<OfferingEditorContainer type="class" expertId="exp_1" />);

  expect(screen.queryByText("First session")).toBeNull();
  expect(button("Publish")).toBeEnabled();
});

it("a picker kept to published hours offers no other start", () => {
  const input = {
    audience: "host" as const,
    data: {},
    zone: "UTC",
    sessionMinutes: 60,
    nowMs: 0,
    leadMs: 0,
  };
  const day = new Date(2027, 0, 11, 12);

  expect(optionsForDay(day, input).length).toBeGreaterThan(0);
  expect(optionsForDay(day, { ...input, ownHoursOnly: true })).toEqual([]);
});

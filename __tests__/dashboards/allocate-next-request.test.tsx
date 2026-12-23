/**
 * The allocate page's way on: a "Next request" link in its header and on the
 * saved page when another booking awaits the expert, the list otherwise.
 */
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

const push = jest.fn();
const refresh = jest.fn();
const invalidateQueries = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));
jest.mock("@/components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => {},
}));
jest.mock("@/components/scheduling/TimePicker", () => ({
  TimePicker: (props: { policy: { onSubmit: (s: object) => void } }) => (
    <button type="button" onClick={() => props.policy.onSubmit({})}>
      Grid saved
    </button>
  ),
}));

import { AllocateClient } from "@/app/dashboard/consultant/[consultantId]/(features)/requests/[requestId]/allocate/AllocateClient";

const BACK = "/dashboard/consultant/c1/requests";
const NEXT = "/dashboard/consultant/c1/requests/r2/allocate?type=subscription";

function renderPage(nextRequestHref: string | null) {
  render(
    <AllocateClient
      subject={{
        expertProfileId: "c1",
        eventType: "subscription",
        eventId: "r1",
      }}
      settled
      backHref={BACK}
      title="Spanish B1"
      viewerZone="Asia/Kolkata"
      nextRequestHref={nextRequestHref}
    />,
  );
}

beforeEach(() => {
  push.mockClear();
  refresh.mockClear();
});

describe("AllocateClient next request", () => {
  it("links to the next request from the header", () => {
    renderPage(NEXT);
    expect(screen.getByRole("link", { name: "Next request" })).toHaveAttribute(
      "href",
      NEXT,
    );
  });

  it("offers the next request once the times are saved, and still leads back to the list", () => {
    renderPage(NEXT);
    fireEvent.click(screen.getByRole("button", { name: "Grid saved" }));

    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain(
      "The times for Spanish B1 are saved.",
    );
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["requests-inbox", "c1"],
    });
    expect(screen.getByRole("link", { name: "Next request" })).toHaveAttribute(
      "href",
      NEXT,
    );
    // The grid is gone: the picks are saved.
    expect(screen.queryByRole("button", { name: "Grid saved" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back to requests" }));
    expect(push).toHaveBeenCalledWith(BACK);
    expect(refresh).toHaveBeenCalled();
  });

  it("shows no link and goes back to the list when nothing else awaits the expert", () => {
    renderPage(null);
    expect(screen.queryByRole("link", { name: "Next request" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Grid saved" }));
    expect(push).toHaveBeenCalledWith(BACK);
    expect(screen.queryByRole("status")).toBeNull();
  });
});

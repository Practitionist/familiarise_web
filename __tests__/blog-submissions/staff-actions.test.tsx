/** The staff page's actions: what a reviewer may press in each case, and what each press sends. */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BlogSubmissionActions } from "@/components/dashboard/backoffice/blog/BlogSubmissionActions";
import type { StaffBlogSubmission } from "@/lib/blog-submissions/contract";

// jsdom has no media queries; the reason dialog asks for one.
window.matchMedia = () =>
  ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }) as unknown as MediaQueryList;

const base = {
  id: "s1",
  status: "SUBMITTED",
  round: 2,
  isSensitive: false,
  viewerIsAdmin: false,
  internalNote: null,
  publishedPath: null,
} as StaffBlogSubmission;

function show(change: Partial<StaffBlogSubmission> = {}) {
  const send = vi.fn(async () => null);
  render(
    <BlogSubmissionActions submission={{ ...base, ...change }} send={send} />,
  );
  return send;
}

const button = (name: string) =>
  screen.getByRole("button", { name }) as HTMLButtonElement;

describe("the decision", () => {
  it("disables approve for staff on a flagged article and says why", () => {
    show({ isSensitive: true });
    expect(button("Approve").disabled).toBe(true);
    expect(screen.getByText(/only an admin can approve it\. You/)).toBeTruthy();
    expect(button("Decline").disabled).toBe(false);
    expect(screen.queryByRole("button", { name: /advice/ })).toBeNull();
  });

  it("lets an admin approve it and clear the flag, sending the version read", () => {
    const send = show({ isSensitive: true, viewerIsAdmin: true });
    expect(button("Clear the advice flag")).toBeTruthy();
    fireEvent.click(button("Approve"));
    expect(send).toHaveBeenCalledWith(
      "/api/admin/blog-submissions/s1",
      expect.objectContaining({ decision: "APPROVED", round: 2 }),
      "Article approved",
    );
  });

  it.each(["Request changes", "Decline"])(
    "%s asks for feedback before it sends anything",
    (name) => {
      const send = show();
      fireEvent.click(button(name));
      expect(send).not.toHaveBeenCalled();
      expect(screen.getByRole("alert").textContent).toMatch("feedback");
    },
  );

  it("stops asking for changes after the last round", () => {
    show({ round: 4 });
    expect(button("Request changes").disabled).toBe(true);
  });
});

it("takes only a blog address when marking an article published", () => {
  const send = show({ status: "APPROVED" });
  const address = screen.getByLabelText("Address of the live article");
  fireEvent.change(address, { target: { value: "https://x.test/a" } });
  fireEvent.click(button("Mark published"));
  expect(send).not.toHaveBeenCalled();
  fireEvent.change(address, { target: { value: "/blog/my-title" } });
  fireEvent.click(button("Mark published"));
  expect(send).toHaveBeenCalledWith(
    "/api/admin/blog-submissions/s1/publish",
    { publishedPath: "/blog/my-title" },
    "Marked as published",
  );
});

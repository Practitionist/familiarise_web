/**
 * A failed back-office page: a short message, Try again, the error id with a
 * copy button, and a way back to the tree's own landing. No stack trace.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const mockParams: { tree?: string } = vi.hoisted(() => ({}));
vi.mock("next/navigation", () => ({
  useParams: () => mockParams,
  useRouter: () => ({ refresh: vi.fn() }),
}));
const mockCapture = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/client-capture", () => ({
  captureClientException: (...a: unknown[]) => mockCapture(...a),
}));

import BackofficeDashboardError from "@/app/dashboard/(backoffice)/[tree]/error";

/** A client-thrown error: no digest, so the boundary shows its card at once. */
const boom = () => {
  const error = new Error('relation "Payment" does not exist');
  error.stack = "Error: boom\n    at readPayments (lib/secret-path.ts:12:3)";
  return error;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mockCapture.mockReturnValue("evt_0123456789abcdef");
});
afterEach(() => vi.restoreAllMocks());

it.each([
  ["admin", "/dashboard/admin/home", "Back to Home"],
  ["staff", "/dashboard/staff/support", "Back to the Support inbox"],
])("links the %s tree back to its own landing", (tree, href, label) => {
  mockParams.tree = tree;
  render(<BackofficeDashboardError error={boom()} reset={vi.fn()} />);
  expect(screen.getByRole("link", { name: label }).getAttribute("href")).toBe(
    href,
  );
});

it("never links to a customer dashboard when the tree is unknown", () => {
  mockParams.tree = "consultant";
  render(<BackofficeDashboardError error={boom()} reset={vi.fn()} />);
  expect(
    screen
      .getByRole("link", { name: "Back to the back office" })
      .getAttribute("href"),
  ).toBe("/dashboard");
});

it("shows a short message, Try again and the error id with a copy button, and no stack trace", async () => {
  mockParams.tree = "admin";
  render(<BackofficeDashboardError error={boom()} reset={vi.fn()} />);
  expect(
    screen.getByText("Something went wrong in the back office"),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: /Try again/ })).toBeTruthy();
  expect(await screen.findByText("evt_0123456789abcdef")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy Error ID" })).toBeTruthy();
  expect(document.body.textContent).not.toContain("secret-path");
  expect(document.body.textContent).not.toContain("does not exist");
});

it("shows no id line when there is no id to copy", () => {
  mockParams.tree = "admin";
  mockCapture.mockReturnValue(undefined);
  render(<BackofficeDashboardError error={boom()} reset={vi.fn()} />);
  expect(screen.queryByText(/Error ID/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy Error ID" })).toBeNull();
});

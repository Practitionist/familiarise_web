/**
 * @vitest-environment jsdom
 */
/**
 * The User 360 PAN panel shows the name the expert stated on their PAN, and its Verify and
 * Reject doors send the PAN ending, that name and the record's stamp as the reviewed values,
 * parsed by the route's schema.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { z } from "zod";

const mockCallOpsDoor = vi.hoisted(() =>
  vi.fn(async function (_url: string, _body: unknown) {
    return {};
  }),
);
vi.mock("../../components/dashboard/backoffice/money/ops-door", () => ({
  callOpsDoor: (url: string, body: unknown) => mockCallOpsDoor(url, body),
}));

import { ExpertPanSection } from "@/components/dashboard/backoffice/users/ExpertPanSection";
import type { User360Pan } from "@/lib/backoffice/user-360-schemas";
import { verifyPanShape } from "@/schemas/payouts";

const USER_ID = "01a26b24-394c-728c-ba28-7c9d32e27bd6";
const VERSION = "a".repeat(64);

beforeAll(() => {
  // The dialog reads a media query and its checkbox measures itself; jsdom has neither.
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  mockCallOpsDoor.mockClear();
});

function pan(overrides: Partial<User360Pan> = {}): User360Pan {
  return {
    state: "PENDING",
    panLast4: "234F",
    panHolderName: "Asha Rao",
    reviewVersion: VERSION,
    payoutHolderName: null,
    namesMatch: false,
    ...overrides,
  };
}

function show(value: User360Pan, canDecide = true) {
  const onDone = vi.fn();
  render(
    <ExpertPanSection
      userId={USER_ID}
      pan={value}
      canDecide={canDecide}
      onDone={onDone}
    />,
  );
  return onDone;
}

async function decide(label: "Verify PAN" | "Reject PAN", reason: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: reason } });
  const buttons = screen.getAllByRole("button", { name: label });
  fireEvent.click(buttons[buttons.length - 1]);
  await waitFor(() => expect(mockCallOpsDoor).toHaveBeenCalledTimes(1));
  return mockCallOpsDoor.mock.calls[0];
}

it("shows the name stated on the PAN", () => {
  show(pan());
  expect(screen.getByText("Name stated on PAN")).toBeTruthy();
  expect(screen.getByText("Asha Rao")).toBeTruthy();
});

it("says when no name is stated on the PAN", () => {
  show(pan({ panHolderName: null }));
  expect(screen.getByText("Not stated")).toBeTruthy();
});

it("Verify PAN sends the PAN ending, the name and the stamp the panel showed", async () => {
  const onDone = show(pan());
  const [url, body] = await decide("Verify PAN", "Checked on the IT portal");

  expect(url).toBe(`/api/admin/users/${USER_ID}/tax-info/verify-pan`);
  expect(z.object(verifyPanShape).parse(body)).toEqual({
    decision: "VERIFY",
    reviewedPanLast4: "234F",
    reviewedPanHolderName: "Asha Rao",
    reviewedPanVersion: VERSION,
  });
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
});

it("Reject PAN sends the same reviewed values", async () => {
  show(pan({ state: "VERIFIED" }));
  const [, body] = await decide("Reject PAN", "Name does not match the card");

  expect(z.object(verifyPanShape).parse(body)).toEqual({
    decision: "REJECT",
    reviewedPanLast4: "234F",
    reviewedPanHolderName: "Asha Rao",
    reviewedPanVersion: VERSION,
  });
});

it("offers no decision to a viewer who may not take it", () => {
  show(pan(), false);
  expect(screen.queryByRole("button", { name: "Verify PAN" })).toBeNull();
});

/**
 * The organisation's "Set times" dialog sends one Idempotency-Key per answer it
 * asks for: a retry replays, a new allocation after a success never does.
 */
import { expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: () => null,
}));

import { AllocateOrgBookingDialog } from "@/app/dashboard/organization/[orgId]/appointments/AllocateOrgBookingDialog";

it("reuses the key on a retry and mints a new one after a success", async () => {
  const fetchMock = vi
    .fn()
    .mockRejectedValueOnce(new Error("network"))
    .mockImplementation(async () => Response.json({ success: true }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  render(
    <AllocateOrgBookingDialog
      orgId="org-1"
      appointmentId="appt-1"
      planTitle="Career chat"
      expertProfileId="expert-1"
      sessionMinutes={60}
    />,
  );
  const open = () => {
    fireEvent.click(screen.getByRole("button", { name: "Set times" }));
    fireEvent.change(screen.getByLabelText(/Audit justification/), {
      target: { value: "Asked by the learner" },
    });
  };
  const submit = async (sent: number) => {
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Confirm Allocation" }),
      );
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(sent));
  };

  open();
  await submit(1);
  await submit(2);
  open();
  await submit(3);

  const keys = fetchMock.mock.calls.map(
    ([, init]) => init.headers["Idempotency-Key"],
  );
  expect(keys[0]).toEqual(expect.any(String));
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

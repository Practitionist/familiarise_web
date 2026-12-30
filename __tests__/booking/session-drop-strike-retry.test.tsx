/**
 * "I can't make this session" when the browser's clock is behind the server's:
 * the first confirm named no strike, the server refuses with
 * SESSION_DROP_STRIKE_UNCONFIRMED, the dialog comes back with the strike
 * warning, and only the expert's second confirmation sends `acceptsStrike: true`.
 * Nothing is retried on its own.
 */
import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { useMentorshipDropActions } from "@/components/appointments/detail/MentorshipDropControls";
import { dropConfirmCopy } from "@/lib/booking/session-drop-rules";
import { SessionDropSchema } from "@/schemas/appointments";

const HOUR = 3_600_000;

function Harness({ dropped = 0 }: Readonly<{ dropped?: number }>) {
  const actions = useMentorshipDropActions({
    appointmentId: "appt-1",
    // The browser reads this session as 25 hours away; the server's clock says less than 24.
    sessions: [
      {
        id: "occ-1",
        startsAt: new Date(Date.now() + 25 * HOUR),
        completionStatus: "SCHEDULED",
      },
    ],
    sessionsDropped: dropped,
    rescheduleOpen: false,
    onChanged: () => undefined,
    enabled: true,
  });
  const [action] = actions.rowActions("occ-1");
  return (
    <>
      <button type="button" onClick={action.onSelect}>
        {action.label}
      </button>
      {actions.dialog}
    </>
  );
}

const renderDrop = (dropped?: number) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness dropped={dropped} />
    </QueryClientProvider>,
  );

const SERVER_WARNING =
  "This session starts in less than 24 hours, so a strike is added.";

beforeEach(() => vi.restoreAllMocks());

it("shows the strike warning after the server's refusal and sends acceptsStrike only on the second confirmation", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      json: async () => ({
        error: SERVER_WARNING,
        code: "SESSION_DROP_STRIKE_UNCONFIRMED",
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ planEndsAt: new Date().toISOString() }),
    });
  global.fetch = fetchMock as unknown as typeof fetch;

  renderDrop();

  fireEvent.click(screen.getByText("I can't make this session"));
  expect(screen.getByText(dropConfirmCopy(null))).toBeInTheDocument();
  fireEvent.click(screen.getByText("Drop session"));

  // The refusal brings the dialog back with the server's own warning; nothing was sent again.
  expect(
    await screen.findByText(SERVER_WARNING, { exact: false }),
  ).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByText("Drop session"));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  const bodies = fetchMock.mock.calls.map(([, init]) =>
    SessionDropSchema.parse(JSON.parse(String((init as RequestInit).body))),
  );
  expect(bodies).toEqual([{ acceptsStrike: false }, { acceptsStrike: true }]);
});

it("offers a third drop with two days' notice, names its strike first and sends acceptsStrike", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ planEndsAt: new Date().toISOString() }),
  });
  global.fetch = fetchMock as unknown as typeof fetch;

  renderDrop(2);
  fireEvent.click(screen.getByText("I can't make this session"));

  expect(screen.getByText(dropConfirmCopy("PAST_FREE"))).toBeInTheDocument();
  fireEvent.click(screen.getByText("Drop session"));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  const [, init] = fetchMock.mock.calls[0];
  expect(
    SessionDropSchema.parse(JSON.parse(String((init as RequestInit).body))),
  ).toEqual({ acceptsStrike: true });
});

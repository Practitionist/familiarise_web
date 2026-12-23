/**
 * A learner's trial cancel clicked on an unpaid screen: the held trial goes
 * through the real reader, mapper, adapter and dialog, the click sends
 * `expectedPaid: false` in the body the trial DELETE parses, and the door's
 * payment-landed refusal closes the dialog with "Your payment just went through".
 * A cancel that never reaches the server is reported through the real Sentry setup.
 */

import { expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { projectRow } from "../fixtures/prisma-projection";
import { NOW, storedTrial } from "../fixtures/stored-bookings";
import {
  SYNTHETIC_DSN,
  scriptedStatusTransport,
  type ScriptedDelivery,
} from "../fixtures/sentry-fake-transport";

// A screen runs the browser SDK; without this a jsdom file is given the server build.
vi.mock("@sentry/nextjs", async () =>
  vi.importActual(
    "../../node_modules/@sentry/nextjs/build/cjs/index.client.js",
  ),
);
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).learnerNavigationModule(),
);
vi.mock("@/lib/auth-client", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).learnerSessionModule(),
);
vi.mock("@/hooks/scheduling/useLazyJoinMeeting", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).lazyJoinModule(),
);
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/components/appointments/consultee/useEventActions", () => ({
  useEventActions: () => ({ handleCancelConfirm: vi.fn(), isLoading: false }),
}));

type Row = Record<string, unknown>;
const mockRows: Record<string, Row[]> = vi.hoisted(() => ({}));
const mockFind = (model: string) => (args: Row) =>
  Promise.resolve((mockRows[model] ?? []).map((r) => projectRow(r, args)));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: () => Promise.resolve([]) },
    learnerProfile: { findUnique: () => Promise.resolve({ userId: "u-l" }) },
    consultation: { findMany: () => Promise.resolve([]) },
    mentorship: { findMany: () => Promise.resolve([]) },
    webinar: { findMany: () => Promise.resolve([]) },
    class: { findMany: () => Promise.resolve([]) },
    trial: { findMany: (a: Row) => mockFind("trial")(a) },
  },
}));
vi.mock("@/lib/appointments/report-anomalies", () => ({
  bookingAnomalies: () => [],
  scheduleAnomalyReport: () => undefined,
}));

import { readConsulteeEvents } from "@/lib/data/consultee-events-read";
import { mapConsulteeEvents } from "@/lib/appointments/map-consultee";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { useConsulteeAppointmentsAdapter } from "@/components/appointments/consultee/ConsulteeAppointmentsAdapter";
import type { TrialRefundQuote } from "@/lib/trials/cancellation";
import { TrialCancelBodySchema } from "@/schemas/trials";
import { initSentry } from "../../sentry.shared.config";

const PAID_QUOTE: TrialRefundQuote = {
  paymentId: "pay-1",
  refundPct: 0,
  estimatedRefundPaise: 0,
  grossPaise: 10_000,
  refundablePaise: 10_000,
  currency: "INR",
  fundingRail: "GATEWAY",
  hoursUntilNextSession: 0.5,
  lessEarlierRefunds: false,
  prorated: false,
  creditRestoresInFull: false,
  tierRefundPct: 0,
};

function Harness({ vm }: { vm: AppointmentVM }) {
  const adapter = useConsulteeAppointmentsAdapter();
  const cancel = adapter.overflowItems(vm).find((i) => i.key === "cancel");
  return (
    <>
      <button type="button" onClick={cancel?.onClick}>
        open cancel
      </button>
      {adapter.renderDialogs()}
    </>
  );
}

it("an unpaid screen sends expectedPaid: false and a landed payment closes the dialog on 'Your payment just went through'", async () => {
  mockRows.trial = [storedTrial(true)];
  const [vm] = mapConsulteeEvents(
    await readConsulteeEvents("cee-1", { kind: "personal" }),
    NOW,
  );
  // The body trial DELETE answers (pinned in __tests__/trials/trial-consultant-cancel.test.ts).
  const fetchMock = vi.fn().mockResolvedValue({
    ok: false,
    status: 409,
    json: async () => ({
      error:
        "Your payment just went through. Review the refund before you cancel.",
      code: "REFUND_QUOTE_CHANGED",
      quote: PAID_QUOTE,
    }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness vm={vm} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "open cancel" }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel trial" }));

  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Your payment just went through" }),
    ),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Cancel trial" }),
    ).not.toBeInTheDocument(),
  );
  const deletes = fetchMock.mock.calls.filter(
    ([, init]) => (init as RequestInit | undefined)?.method === "DELETE",
  );
  expect(deletes).toHaveLength(1);
  const [url, init] = deletes[0] as [string, RequestInit];
  expect(url).toBe("/api/trials/t-1");
  expect(TrialCancelBodySchema.parse(JSON.parse(String(init.body)))).toEqual({
    confirmedRefundPaise: 0,
    expectedPaid: false,
  });
  expect(mockToast).not.toHaveBeenCalledWith(
    expect.objectContaining({ title: "Trial cancelled" }),
  );
});

it("a cancel that never reaches the server is reported, though it reads like a dropped request", async () => {
  const sent: ScriptedDelivery[] = [];
  // jsdom has no performance entries, which the browser SDK's web vitals read.
  globalThis.performance.getEntriesByType = () => [];
  initSentry({
    dsn: SYNTHETIC_DSN,
    enabled: true,
    tracesSampleRate: 0,
    transport: scriptedStatusTransport([], sent),
  });
  mockRows.trial = [storedTrial(true)];
  const [vm] = mapConsulteeEvents(
    await readConsulteeEvents("cee-1", { kind: "personal" }),
    NOW,
  );
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") throw new TypeError("Failed to fetch");
    return { ok: true, status: 200, json: async () => PAID_QUOTE };
  }) as unknown as typeof fetch;

  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness vm={vm} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "open cancel" }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel trial" }));

  await waitFor(() =>
    expect(sent.map((d) => d.event.exception?.values?.at(-1)?.value)).toContain(
      "Failed to fetch",
    ),
  );
});

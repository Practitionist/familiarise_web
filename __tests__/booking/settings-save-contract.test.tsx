/**
 * What each settings page's save sends, parsed by the route's own schema: the
 * Profile page sends no hours, the Availability page sends them with the digest
 * it loaded; an hours save answered AVAILABILITY_CHANGED reloads the latest
 * hours into the form and says so.
 */
import * as React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TConsultantProfile } from "@/types/consultant";
import { consultantPublicApiSchema } from "@/lib/data/consultant-public";
import {
  AVAILABILITY_CHANGED,
  consultantSettingsSaveSchema,
} from "@/schemas/consultant-settings";

const mockToast = jest.fn();
jest.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import {
  HOURS_CHANGED_MESSAGE,
  HOURS_CHANGED_TITLE,
  useConsultantSettingsForm,
} from "../../app/dashboard/consultant/[consultantId]/(features)/settings/use-consultant-settings-form";

const LOADED = "a".repeat(64);
const LATEST = "b".repeat(64);
const DOMAIN = "6f1d8a52-3b8e-4c34-9a55-0b6f3d1c2e10";

/** The owner GET's `data` as the browser receives it (JSON, dates as strings). */
function ownerRead(
  digest: string,
  window: { start: number; end: number },
): TConsultantProfile {
  const row = {
    id: "cp-1",
    userId: "u-1",
    domainId: DOMAIN,
    description: "Coach",
    experience: 5,
    scheduleType: "WEEKLY",
    domain: { id: DOMAIN, name: "Careers" },
    subDomains: [],
    tags: [],
    user: { id: "u-1", timezone: "Asia/Kolkata", linkedinUrl: null },
    availabilityWindowsWeekly: [
      {
        id: "w-1",
        consultantProfileId: "cp-1",
        timezone: "Asia/Kolkata",
        localStartDay: "TUESDAY",
        localEndDay: "TUESDAY",
        localStartMinutes: window.start,
        localEndMinutes: window.end,
        startDay: "TUESDAY",
        endDay: "TUESDAY",
        startTimeUtc: window.start - 330,
        endTimeUtc: window.end - 330,
        utcOffsetMinutes: 330,
      },
    ],
    availabilityWindowsCustom: [],
    availabilityDigest: digest,
  };
  return JSON.parse(JSON.stringify(consultantPublicApiSchema.parse(row)));
}

const loaded = ownerRead(LOADED, { start: 600, end: 720 });
const latest = ownerRead(LATEST, { start: 1080, end: 1200 });

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let saveAnswer: { status: number; body: unknown } = {
  status: 200,
  body: { data: { id: "cp-1" } },
};

/** The parts of a fetch Response the hook reads; jsdom has no Response. */
const json = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: async () => body,
  }) as unknown as Response;

beforeEach(() => {
  calls = [];
  mockToast.mockClear();
  saveAnswer = { status: 200, body: { data: { id: "cp-1" } } };
  globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.includes("/content/")) return json(200, []);
    if (url.endsWith("/can-switch-schedule")) {
      return json(200, { canSwitch: true });
    }
    if (method === "GET") return json(200, { data: latest });
    if (url.endsWith("?preview=availability")) {
      return json(200, { preview: { sessions: [], customDatesRemoved: 0 } });
    }
    return json(saveAnswer.status, saveAnswer.body);
  }) as typeof fetch;
});

function renderForm(options: Parameters<typeof useConsultantSettingsForm>[1]) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useConsultantSettingsForm(loaded, options), {
    wrapper,
  });
}

const submit = (form: ReturnType<typeof renderForm>) =>
  act(async () => {
    await form.result.current.handleSubmit({
      preventDefault: () => undefined,
    } as unknown as React.FormEvent);
  });

const puts = () => calls.filter((call) => call.method === "PUT");

it("the Profile page sends the profile and no hours", async () => {
  const form = renderForm({ content: true });
  await waitFor(() => expect(form.result.current.isContentLoading).toBe(false));

  await submit(form);

  expect(puts().map((call) => call.url)).toEqual([
    "/api/user/consultants/cp-1",
  ]);
  const parsed = consultantSettingsSaveSchema.parse(puts()[0].body);
  expect(parsed.availability).toBeUndefined();
});

it("the Availability page sends its hours with the digest it loaded, to the preview and the save", async () => {
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );

  await submit(form);

  expect(puts().map((call) => call.url)).toEqual([
    "/api/user/consultants/cp-1?preview=availability",
    "/api/user/consultants/cp-1",
  ]);
  for (const call of puts()) {
    const parsed = consultantSettingsSaveSchema.parse(call.body);
    expect(parsed.availability?.digest).toBe(LOADED);
    expect(parsed.availability?.scheduleType).toBe("WEEKLY");
    expect(parsed.availability?.weeklyTimezone).toBe("Asia/Kolkata");
  }
});

it("an hours save refused as changed loads the latest hours and says so", async () => {
  saveAnswer = {
    status: 409,
    body: {
      error: AVAILABILITY_CHANGED.message,
      code: AVAILABILITY_CHANGED.code,
    },
  };
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );

  await submit(form);

  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday?.[0]).toMatchObject({
      startTime: "18:00",
      endTime: "20:00",
    }),
  );
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: HOURS_CHANGED_TITLE,
      description: HOURS_CHANGED_MESSAGE,
    }),
  );
});

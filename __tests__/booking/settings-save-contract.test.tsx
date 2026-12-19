/**
 * What each settings page's save sends, parsed by the route's own schema: the
 * Profile page sends no hours, the Availability page sends them with the digest
 * it loaded; an hours save answered AVAILABILITY_CHANGED reloads the latest
 * hours into the form and says so, or says the reload failed, keeps saving
 * blocked and offers it again.
 */
import * as React from "react";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TConsultantProfile } from "@/types/consultant";
import { consultantPublicApiSchema } from "@/lib/data/consultant-public";
import {
  AVAILABILITY_CHANGED,
  consultantSettingsSaveSchema,
} from "@/schemas/consultant-settings";

/** Each toast hands back its own handle, as the real `toast()` does. */
const mockToast = jest.fn((_toast: Record<string, unknown>) => ({
  id: "t",
  dismiss: jest.fn(),
  update: jest.fn(),
}));
jest.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import {
  HOURS_CHANGED_MESSAGE,
  HOURS_CHANGED_TITLE,
  HOURS_RELOAD_ACTION,
  HOURS_RELOAD_FAILED_MESSAGE,
  useConsultantSettingsForm,
} from "../../app/dashboard/consultant/[consultantId]/(features)/settings/use-consultant-settings-form";
import { ConsultantSettingsLoader } from "../../app/dashboard/consultant/[consultantId]/(features)/settings/ConsultantSettingsLoader";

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
        expertProfileId: "cp-1",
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
/** `latest`'s Tuesday 18:00–20:00 IST as a save sends it. */
const LATEST_WEEKLY_ON_THE_WIRE = [
  {
    dayOfWeekforStartTimeInUTC: "TUESDAY",
    dayOfWeekforEndTimeInUTC: "TUESDAY",
    startsAt: "1970-01-01T12:30:00.000Z",
    endsAt: "1970-01-01T14:30:00.000Z",
  },
];

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let saveAnswer: { status: number; body: unknown } = {
  status: 200,
  body: { data: { id: "cp-1" } },
};
/** How each reload of the owner read answers, in order; then it succeeds. */
let reloadAnswers: ("loaded" | "unavailable" | "rejected")[] = [];
/** Bookings the preview lists outside the new hours: any makes the save wait for a confirm. */
let previewSessions: unknown[] = [];
const HOURS_CHANGED_409 = {
  status: 409,
  body: {
    error: AVAILABILITY_CHANGED.message,
    code: AVAILABILITY_CHANGED.code,
  },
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
  reloadAnswers = [];
  previewSessions = [];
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
    if (method === "GET") {
      const answer = reloadAnswers.shift();
      if (answer === "rejected") throw new TypeError("Failed to fetch");
      if (answer === "unavailable") {
        return json(503, { error: "Service unavailable" });
      }
      return json(200, { data: answer === "loaded" ? loaded : latest });
    }
    if (url.endsWith("?preview=availability")) {
      return json(200, {
        preview: { sessions: previewSessions, customDatesRemoved: 0 },
      });
    }
    return json(saveAnswer.status, saveAnswer.body);
  }) as typeof fetch;
});

function renderForm(
  options: Parameters<typeof useConsultantSettingsForm>[1],
  profile: TConsultantProfile = loaded,
) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useConsultantSettingsForm(profile, options), {
    wrapper,
  });
}

/** The form's latest render, from `renderHook` or from the page's loader. */
type FormHandle = {
  result: { current: ReturnType<typeof useConsultantSettingsForm> };
};

const submit = (form: FormHandle) =>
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
  saveAnswer = HOURS_CHANGED_409;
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

/** What each toast said, in order. */
const toastsSaid = () =>
  mockToast.mock.calls.map(
    ([t]) => (t as { description?: string }).description,
  );

/** The hours the next accepted save sends, parsed by the route's schema. */
async function nextSaveSends(form: FormHandle) {
  saveAnswer = { status: 200, body: { data: { id: "cp-1" } } };
  previewSessions = [];
  await submit(form);
  return consultantSettingsSaveSchema.parse(puts().at(-1)?.body).availability;
}

it("a refused save whose reload fails says so, sends nothing, and the retry installs the latest hours and digest", async () => {
  saveAnswer = HOURS_CHANGED_409;
  reloadAnswers = ["unavailable"];
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );

  await submit(form);

  expect(toastsSaid()).toEqual([HOURS_RELOAD_FAILED_MESSAGE]);
  expect(form.result.current.saveBlockedReason).toBe(
    HOURS_RELOAD_FAILED_MESSAGE,
  );
  const sent = puts().length;
  await submit(form);
  expect(puts()).toHaveLength(sent);

  const retry = mockToast.mock.calls[0][0].action as React.ReactElement<{
    onClick: () => void;
  }>;
  await act(async () => {
    retry.props.onClick();
  });
  await waitFor(() => expect(form.result.current.saveBlockedReason).toBeNull());
  expect(toastsSaid().at(-1)).toBe(HOURS_CHANGED_MESSAGE);
  expect(form.result.current.weeklySlots.tuesday?.[0]).toMatchObject({
    startTime: "18:00",
    endTime: "20:00",
  });
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
  expect(availability?.availabilityWindowsWeekly).toEqual(
    LATEST_WEEKLY_ON_THE_WIRE,
  );
});

it("a held save refused as changed, whose reload is rejected, keeps the dialog asking; its retry clears the stale save", async () => {
  previewSessions = [
    {
      appointmentId: "a-1",
      startsAt: "2099-12-10T06:00:00.000Z",
      held: false,
    },
  ];
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );
  await submit(form);
  expect(form.result.current.pendingSave?.saved).toBe(false);
  saveAnswer = HOURS_CHANGED_409;
  reloadAnswers = ["rejected"];

  let refused: unknown;
  await act(async () => {
    await form.result.current.confirmPendingSave().catch((error: unknown) => {
      refused = error;
    });
  });

  expect((refused as Error).message).toBe(HOURS_RELOAD_FAILED_MESSAGE);
  expect(toastsSaid()).not.toContain(HOURS_CHANGED_MESSAGE);
  expect(form.result.current.hoursReloadFailed).toBe(true);
  const sent = puts().length;

  await act(async () => {
    await form.result.current.confirmPendingSave();
  });

  expect(puts()).toHaveLength(sent);
  expect(form.result.current.pendingSave).toBeNull();
  expect(toastsSaid().at(-1)).toBe(HOURS_CHANGED_MESSAGE);
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
  expect(availability?.availabilityWindowsWeekly).toEqual(
    LATEST_WEEKLY_ON_THE_WIRE,
  );
});

/** The Availability form as the page mounts it: its profile is the loader's query data. */
function renderUnderLoader(client = new QueryClient()): FormHandle {
  const handle = { result: { current: null } } as unknown as FormHandle;
  function Probe({ consultant }: Readonly<{ consultant: TConsultantProfile }>) {
    const form = useConsultantSettingsForm(consultant, {
      scheduleSwitch: true,
      hours: true,
    });
    React.useEffect(() => {
      handle.result.current = form;
    });
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <ConsultantSettingsLoader consultantId="cp-1">
        {(consultant) => <Probe consultant={consultant} />}
      </ConsultantSettingsLoader>
    </QueryClientProvider>,
  );
  return handle;
}

/** Reads of the owner profile, the one resource the loader and the reload share. */
const ownerReads = () =>
  calls.filter(
    (call) =>
      call.method === "GET" && call.url === "/api/user/consultants/cp-1",
  );

it("a refused save reads the latest hours once, and the page shows what that read decided", async () => {
  reloadAnswers = ["loaded", "unavailable"];
  saveAnswer = HOURS_CHANGED_409;
  const form = renderUnderLoader();
  await waitFor(() =>
    expect(form.result.current?.weeklySlots.tuesday?.[0]).toMatchObject({
      startTime: "10:00",
    }),
  );

  await submit(form);
  // Anything the reload set off has landed.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  // Blocked, and still showing the hours it loaded: the one failed read decided both.
  expect({
    rows: form.result.current.weeklySlots.tuesday?.[0]?.startTime,
    blocked: form.result.current.saveBlockedReason,
  }).toEqual({ rows: "10:00", blocked: HOURS_RELOAD_FAILED_MESSAGE });
  expect(ownerReads()).toHaveLength(2);

  const retry = mockToast.mock.calls.at(-1)?.[0].action as React.ReactElement<{
    onClick: () => void;
  }>;
  await act(async () => {
    retry.props.onClick();
  });
  await waitFor(() => expect(form.result.current.saveBlockedReason).toBeNull());
  expect(toastsSaid().at(-1)).toBe(HOURS_CHANGED_MESSAGE);
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
  expect(availability?.availabilityWindowsWeekly).toEqual(
    LATEST_WEEKLY_ON_THE_WIRE,
  );
});

/** The handle `toast()` returned for the toast that said `description`. */
const handleOf = (description: string) => {
  const i = mockToast.mock.calls.findIndex(
    ([t]) => t.description === description,
  );
  return mockToast.mock.results[i]?.value as { dismiss: jest.Mock };
};

it("the lasting reload-failed toast is dismissed once a retry loads the hours", async () => {
  saveAnswer = HOURS_CHANGED_409;
  reloadAnswers = ["unavailable"];
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );
  await submit(form);
  const failed = handleOf(HOURS_RELOAD_FAILED_MESSAGE);
  expect(failed.dismiss).not.toHaveBeenCalled();

  await act(async () => {
    (
      mockToast.mock.calls[0][0].action as React.ReactElement<{
        onClick: () => void;
      }>
    ).props.onClick();
  });

  await waitFor(() => expect(failed.dismiss).toHaveBeenCalled());
});

it("the lasting reload-failed toast is dismissed when the form unmounts", async () => {
  saveAnswer = HOURS_CHANGED_409;
  reloadAnswers = ["unavailable"];
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );
  await submit(form);
  const failed = handleOf(HOURS_RELOAD_FAILED_MESSAGE);

  form.unmount();

  expect(failed.dismiss).toHaveBeenCalled();
});

it("with the toast closed, the page's own reset button loads the latest hours and unblocks saving", async () => {
  saveAnswer = HOURS_CHANGED_409;
  reloadAnswers = ["unavailable"];
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );
  await submit(form);
  expect(form.result.current.resetLabel).toBe(HOURS_RELOAD_ACTION);

  await act(async () => {
    form.result.current.reset();
  });

  await waitFor(() => expect(form.result.current.saveBlockedReason).toBeNull());
  expect(form.result.current.resetLabel).toBeUndefined();
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
  expect(availability?.availabilityWindowsWeekly).toEqual(
    LATEST_WEEKLY_ON_THE_WIRE,
  );
});

it("a schedule type switched by another tab mid-save reloads the hours like any newer hours", async () => {
  saveAnswer = {
    status: 409,
    body: {
      error: "Your schedule type changed in another tab. Reload and try again.",
      code: "SCHEDULE_SWITCH_CONFLICT",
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
    }),
  );
  expect(toastsSaid().at(-1)).toBe(HOURS_CHANGED_MESSAGE);
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
});

/** The Availability form at 09:00 on the hours `loaded` holds, with the loader's query client. */
async function openAtNine() {
  reloadAnswers = ["loaded"];
  const client = new QueryClient();
  const form = renderUnderLoader(client);
  await waitFor(() =>
    expect(form.result.current?.weeklySlots.tuesday?.[0]).toMatchObject({
      startTime: "10:00",
    }),
  );
  return { form, client };
}

/**
 * 09:02: the loader's query refetches (a reconnect) and reads the hours another
 * tab saved. The query hands them to the form on a later task, awaited here.
 */
const refetchAtNineOhTwo = (client: QueryClient) =>
  act(async () => {
    await client.refetchQueries();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

/** Moves Tuesday's first window to end at `endTime`, as the time picker does. */
const endTuesdayAt = (form: FormHandle, endTime: string) =>
  act(async () => {
    form.result.current.handleUpdateSlot("tuesday", 0, "endTime", endTime);
  });

/** Tuesday 10:00–13:00 IST, the draft `endTuesdayAt(form, "13:00")` leaves on `loaded`. */
const DRAFT_WEEKLY_ON_THE_WIRE = [
  {
    dayOfWeekforStartTimeInUTC: "TUESDAY",
    dayOfWeekforEndTimeInUTC: "TUESDAY",
    startsAt: "1970-01-01T04:30:00.000Z",
    endsAt: "1970-01-01T07:30:00.000Z",
  },
];

it("a refetch under an untouched form installs the refetched hours with their own digest, so the next edit saves", async () => {
  const { form, client } = await openAtNine();

  await refetchAtNineOhTwo(client);

  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday?.[0]).toMatchObject({
      startTime: "18:00",
      endTime: "20:00",
    }),
  );
  // The expert adjusts the hours now on screen and saves.
  await endTuesdayAt(form, "21:00");
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
  expect(availability?.availabilityWindowsWeekly).toEqual([
    { ...LATEST_WEEKLY_ON_THE_WIRE[0], endsAt: "1970-01-01T15:30:00.000Z" },
  ]);
});

it("a refetch under an edited form keeps the draft and the digest it was made from; the refused save then loads the latest hours", async () => {
  const { form, client } = await openAtNine();
  await endTuesdayAt(form, "13:00");

  await refetchAtNineOhTwo(client);

  expect(form.result.current.weeklySlots.tuesday?.[0]).toMatchObject({
    startTime: "10:00",
    endTime: "13:00",
  });
  // The save carries the draft with the digest of the hours it was made from, and is refused.
  saveAnswer = HOURS_CHANGED_409;
  await submit(form);
  const refused = consultantSettingsSaveSchema.parse(
    puts().at(-1)?.body,
  ).availability;
  expect(refused?.digest).toBe(LOADED);
  expect(refused?.availabilityWindowsWeekly).toEqual(DRAFT_WEEKLY_ON_THE_WIRE);
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday?.[0]).toMatchObject({
      startTime: "18:00",
      endTime: "20:00",
    }),
  );
  expect(toastsSaid().at(-1)).toBe(HOURS_CHANGED_MESSAGE);
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
  expect(availability?.availabilityWindowsWeekly).toEqual(
    LATEST_WEEKLY_ON_THE_WIRE,
  );
});

it("resetting an edited form after a refetch installs the refetched hours with their own digest", async () => {
  const { form, client } = await openAtNine();
  await endTuesdayAt(form, "13:00");
  await refetchAtNineOhTwo(client);

  await act(async () => {
    form.result.current.reset();
  });

  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday?.[0]).toMatchObject({
      startTime: "18:00",
      endTime: "20:00",
    }),
  );
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
  expect(availability?.availabilityWindowsWeekly).toEqual(
    LATEST_WEEKLY_ON_THE_WIRE,
  );
});

it("a save whose follow-up read fails keeps saving blocked until the saved hours load", async () => {
  reloadAnswers = ["unavailable"];
  const form = renderForm({ scheduleSwitch: true, hours: true });
  await waitFor(() =>
    expect(form.result.current.weeklySlots.tuesday).toHaveLength(1),
  );

  await submit(form);

  expect(form.result.current.saveBlockedReason).toBe(
    HOURS_RELOAD_FAILED_MESSAGE,
  );
  expect(form.result.current.resetLabel).toBe(HOURS_RELOAD_ACTION);
  expect(
    mockToast.mock.calls.map(([t]) => t.title as string | undefined),
  ).not.toContain(HOURS_CHANGED_TITLE);

  await act(async () => {
    form.result.current.reset();
  });
  await waitFor(() => expect(form.result.current.saveBlockedReason).toBeNull());
  const availability = await nextSaveSends(form);
  expect(availability?.digest).toBe(LATEST);
});

it("a save refused over one custom date names its date and time, not its place in the list", async () => {
  const customLoaded: TConsultantProfile = {
    ...loaded,
    scheduleType: "CUSTOM",
    availabilityWindowsWeekly: [],
    availabilityWindowsCustom: JSON.parse(
      JSON.stringify([
        {
          id: "c-1",
          expertProfileId: "cp-1",
          startsAt: "2099-01-06T10:00:00.000Z",
          endsAt: "2099-01-06T12:00:00.000Z",
        },
      ]),
    ),
  };
  saveAnswer = {
    status: 400,
    body: { error: "Window 1 has already ended", code: "PAST", index: 0 },
  };
  const form = renderForm({ scheduleSwitch: true, hours: true }, customLoaded);
  await waitFor(() =>
    expect(Object.keys(form.result.current.customSlots)).toHaveLength(1),
  );

  await submit(form);

  const sent = consultantSettingsSaveSchema.parse(puts().at(-1)?.body)
    .availability?.availabilityWindowsCustom;
  expect(sent).toHaveLength(1);
  const day = new Date(sent![0].startsAt).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  const said = toastsSaid().at(-1);
  expect(said).toMatch(
    / has already ended\. Remove it or pick a later time\.$/,
  );
  expect(said).toContain(`${day}, `);
  expect(said).not.toMatch(/Window \d/);
});

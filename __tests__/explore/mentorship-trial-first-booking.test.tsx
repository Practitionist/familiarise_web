/**
 * An expert with no learner profile yet books a first trial from the real
 * trial step: the profile read answers 404, and the step still posts a body
 * that POST /api/trials parses, leaving the profile to the route.
 */

import { beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import { CreateTrialSchema } from "@/schemas/trials";

const mockToast = vi.hoisted(() => vi.fn());
/** What the step's early eligibility read answers; nothing for a learner with no profile. */
const mockEligibility = vi.hoisted(() => ({
  data: undefined as { isEligible: boolean; reason: string } | undefined,
}));

vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-expert" } } }),
}));
const mockPush = vi.hoisted(() => vi.fn());
const mockQuery = vi.hoisted(() => ({ current: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(mockQuery.current),
  usePathname: () => "/explore/experts/cp-other",
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
  useQuery: () => ({ data: mockEligibility.data }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({ formatBuyerPriceLabel: () => "₹0" }),
}));
vi.mock("@/lib/scheduling/use-availability-window", () => ({
  invalidateAvailability: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
// The picker hands back one window of the trial's length.
vi.mock("@/components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: ({
    onChange,
  }: {
    onChange: (v: { startsAt: string; endsAt: string }) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        onChange({
          startsAt: "2027-01-05T10:00:00.000Z",
          endsAt: "2027-01-05T10:30:00.000Z",
        })
      }
    >
      Pick a time
    </button>
  ),
}));

import { MentorshipTrialStep } from "@/app/explore/experts/[expertId]/components/MentorshipTrialStep";

type Call = { url: string; method: string; body: unknown };
const calls: Call[] = [];
/** What POST /api/trials answers, in order; booked once they run out. */
const trialAnswers: { status: number; body: unknown }[] = [];

// jsdom has no Response: the fields requireJsonResponse reads.
const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get: (name: string) =>
      name.toLowerCase() === "content-type" ? "application/json" : null,
  },
  json: async () => body,
});

beforeEach(() => {
  calls.length = 0;
  mockEligibility.data = undefined;
  mockToast.mockClear();
  mockPush.mockClear();
  mockQuery.current = "";
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.startsWith("/api/profiles/learner")) {
      return json(404, { error: "Learner profile not found" });
    }
    if (url === "/api/trials" && method === "POST") {
      const next = trialAnswers.shift();
      return next ? json(next.status, next.body) : json(201, { success: true });
    }
    return json(500, { error: "unexpected call" });
  });
  Object.assign(global, { fetch: fetchMock });
});

const openStep = () =>
  render(
    <MentorshipTrialStep
      expertProfileId="cp-other"
      expertName="Other Expert"
      mentorshipPlanId="plan-1"
      planTitle="Mentorship"
      trialDurationMinutes={30}
      trialPricePaise={0}
      zone="Asia/Kolkata"
      onBack={vi.fn()}
      onDone={vi.fn()}
    />,
  );

it("over a class or webinar seat, books only after the learner ticks the box", async () => {
  trialAnswers.push({
    status: 409,
    body: { error: "Confirm it.", code: "SEAT_CLASH_UNCONFIRMED" },
  });
  openStep();
  fireEvent.click(screen.getByText("Pick a time"));
  fireEvent.click(screen.getByText("Book trial"));

  const box = await screen.findByRole("checkbox", {
    name: /Book this session as well/,
  });
  const book = screen.getByText("Book trial");
  await waitFor(() => expect(book).toBeDisabled());
  expect(mockToast).not.toHaveBeenCalled();

  fireEvent.click(box);
  fireEvent.click(screen.getByText("Book trial"));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Trial booked" }),
    ),
  );
  const posted = calls
    .filter((c) => c.url === "/api/trials")
    .map((c) => CreateTrialSchema.parse(c.body).acceptSeatClash);
  expect(posted).toEqual([undefined, true]);
});

it("posts the first trial without a learner profile, and the route's schema accepts it", async () => {
  openStep();
  fireEvent.click(screen.getByText("Pick a time"));
  fireEvent.click(screen.getByText("Book trial"));

  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Trial booked" }),
    ),
  );
  const posted = calls.find((c) => c.url === "/api/trials");
  expect(posted?.method).toBe("POST");
  const parsed = CreateTrialSchema.safeParse(posted?.body);
  expect(parsed.success).toBe(true);
  expect(parsed.data?.learnerProfileId).toBeUndefined();
  // No profile, so no earlier trial to check: the route's own guards decide.
  expect(calls.some((c) => c.url.includes("check-eligibility"))).toBe(false);
});

it("says why a learner can't have a free trial in place of the times", () => {
  const reason = "You've booked 3 free trials in the last 30 days.";
  mockEligibility.data = { isEligible: false, reason };
  render(
    <MentorshipTrialStep
      expertProfileId="cp-other"
      expertName="Other Expert"
      mentorshipPlanId="plan-1"
      planTitle="Mentorship"
      trialDurationMinutes={30}
      trialPricePaise={0}
      zone="Asia/Kolkata"
      onBack={vi.fn()}
      onDone={vi.fn()}
    />,
  );
  expect(screen.getByRole("status")).toHaveTextContent(reason);
  expect(screen.queryByText("Pick a time")).toBeNull();
  expect(screen.queryByRole("button", { name: "Book trial" })).toBeNull();
});

it("sends an account that has not finished onboarding there, and comes back to the picked time", async () => {
  trialAnswers.push({
    status: 403,
    body: { error: "Finish setting up.", code: "ONBOARDING_REQUIRED" },
  });
  openStep();
  fireEvent.click(screen.getByText("Pick a time"));
  fireEvent.click(screen.getByText("Book trial"));

  await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  expect(mockToast).not.toHaveBeenCalled();
  const onboarding = new URL(mockPush.mock.calls[0][0], "https://x.test");
  expect(onboarding.pathname).toBe("/form/onboarding");
  const back = new URL(
    onboarding.searchParams.get("callbackUrl") ?? "",
    "https://x.test",
  );
  expect(back.pathname).toBe("/explore/experts/cp-other");

  // The return opens the step with that time chosen, so the button is live at once.
  cleanup();
  calls.length = 0;
  mockQuery.current = back.search;
  openStep();
  fireEvent.click(screen.getByText("Book trial"));
  await waitFor(() =>
    expect(calls.at(-1)).toMatchObject({
      url: "/api/trials",
      body: { slot: { startsAt: "2027-01-05T10:00:00.000Z" } },
    }),
  );
});

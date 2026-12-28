/**
 * @vitest-environment jsdom
 */

/**
 * Learner Settings: the front page says an empty learning profile is empty, and
 * the form sends the same two requests, resets, and holds a link while unsaved.
 */
import { beforeEach, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { User } from "@prisma/client";
import type { UserProfileIds } from "@/types/user";

const nav = vi.hoisted(() => ({ pathname: "", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ learnerId: "lp1" }),
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push }),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
const reauth = vi.hoisted(() =>
  vi.fn(async (_url: string, _init: RequestInit) => new Response("{}")),
);
vi.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: reauth }));

import LearnerSettingsLayout from "@/app/dashboard/learner/[learnerId]/(features)/settings/layout";
import LearningProfileForm from "@/app/dashboard/learner/[learnerId]/(features)/settings/profile/LearningProfileForm";
import { UserProvider } from "@/app/dashboard/learner/[learnerId]/UserContext";
import { createLearnerQueries } from "@/lib/dashboard-queries";

const owner = { id: "u1", learnerProfileId: "lp1" } as unknown as User &
  UserProfileIds;

const work = {
  id: "w1",
  company: "Sample Company",
  companyDomain: null,
  title: "Analyst",
  location: null,
  startDate: "2021-01-01T00:00:00.000Z",
  endDate: null,
  isCurrent: true,
  description: null,
};

const profile = (filled: boolean) => ({
  id: "lp1",
  aboutMe: filled ? "I analyse data" : null,
  preferredLanguage: null,
  goals: null,
  careerStage: filled ? "MID_CAREER" : null,
  skillsToDevelop: filled ? ["SQL"] : [],
  budgetPreference: null,
  user: { id: "u1", educations: [], workExperiences: filled ? [work] : [] },
});

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
  Response.json({ data: profile(true) }),
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
});

function renderWith(filled: boolean, node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    createLearnerQueries("lp1").settings.queryKey,
    profile(filled) as never,
  );
  return render(
    <QueryClientProvider client={client}>
      <UserProvider userDetails={owner} learner={null}>
        {node}
      </UserProvider>
    </QueryClientProvider>,
  );
}

it.each([
  [false, 1],
  [true, 0],
])("front page: filled=%s shows the empty status %s time", (filled, times) => {
  nav.pathname = "/dashboard/learner/lp1/settings";
  renderWith(
    filled,
    <LearnerSettingsLayout>
      <p />
    </LearnerSettingsLayout>,
  );
  expect(screen.queryAllByText("Not filled in yet")).toHaveLength(times);
  expect(screen.queryByRole("heading", { name: /Needs you/ })).toBeNull();
  expect(
    screen.getByRole("link", { name: "Learning profile" }),
  ).toHaveAttribute("href", "/dashboard/learner/lp1/settings/profile");
});

it("saves the profile and the background with the same payloads", async () => {
  renderWith(true, <LearningProfileForm learnerId="lp1" />);
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  const skills = screen.getByLabelText("Skills to develop");
  fireEvent.change(skills, { target: { value: "SQL," } });
  expect(skills).toHaveValue("SQL,");
  fireEvent.change(skills, { target: { value: "SQL, Python" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith({ title: "Learning profile saved" }),
  );
  const [url, init] = fetchMock.mock.calls[0];
  expect([url, init?.method]).toEqual(["/api/user/learners/lp1", "PATCH"]);
  expect(JSON.parse(String(init?.body))).toEqual({
    aboutMe: "I analyse data",
    preferredLanguage: null,
    goals: null,
    careerStage: "MID_CAREER",
    skillsToDevelop: ["SQL", "Python"],
    budgetPreference: null,
  });
  const [userUrl, userInit] = reauth.mock.calls[0];
  expect([userUrl, userInit.method]).toEqual(["/api/user/u1", "PATCH"]);
  expect(JSON.parse(String(userInit.body))).toEqual({
    educationHistory: [],
    workExperiences: [
      {
        company: "Sample Company",
        title: "Analyst",
        startDate: "2021-01-01T00:00:00.000Z",
        isCurrent: true,
      },
    ],
  });
});

it("holds a link while unsaved, and Reset puts the saved values back", () => {
  renderWith(
    true,
    <>
      <a href="/elsewhere">Elsewhere</a>
      <LearningProfileForm learnerId="lp1" />
    </>,
  );
  fireEvent.change(screen.getByLabelText("About me"), {
    target: { value: "Changed" },
  });
  fireEvent.change(screen.getByLabelText("Skills to develop"), {
    target: { value: "Go" },
  });
  fireEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
  expect(screen.getByText("Leave without saving?")).toBeInTheDocument();
  expect(nav.push).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Stay" }));
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  expect(screen.getByLabelText("About me")).toHaveValue("I analyse data");
  expect(screen.getByLabelText("Skills to develop")).toHaveValue("SQL");
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

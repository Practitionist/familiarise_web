/**
 * Operator view of a learner's dashboard: the page greets and computes Needs
 * you for the viewed learner, the header names the operator by their own role,
 * and the owner-only "Your …" settings copy stays with the owner.
 */

import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Prisma, User } from "@prisma/client";
import type { UserProfileIds } from "@/types/user";

import type { publicProfileUserSelect } from "../../lib/data/expert-public";
import type { TLearnerProfile } from "../../types/learner";

const mockHomeTab = vi.hoisted(() =>
  vi.fn((_props: Record<string, unknown>) => null),
);
vi.mock(
  "../../app/dashboard/learner/[learnerId]/(features)/home/HomeTab",
  () => ({
    __esModule: true,
    default: (props: Record<string, unknown>) => mockHomeTab(props),
  }),
);
let mockPathname = vi.hoisted(
  () => "/dashboard/learner/cp_learner/settings/profile",
);
const mockSessionUser = vi.hoisted(() => ({
  id: "u_operator",
  name: "Natalie Brown",
  role: "STAFF",
  staffProfileId: "sp_1",
  onboardingCompleted: true,
  organizationMemberships: [],
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: mockSessionUser }, isPending: false }),
}));
vi.mock("../../hooks/use-hydrated", () => ({ useHydrated: () => true }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ learnerId: "cp_learner" }),
  usePathname: () => mockPathname,
}));

import { ContextSwitcher } from "../../components/dashboard/ContextSwitcher";
import HomePageClient from "../../app/dashboard/learner/[learnerId]/(features)/home/HomePageClient";
import LearnerSettingsLayout from "../../app/dashboard/learner/[learnerId]/(features)/settings/layout";
import { UserProvider } from "../../app/dashboard/learner/[learnerId]/UserContext";
import { createLearnerQueries } from "../../lib/dashboard-queries";
import {
  personalHomeTitle,
  personalShellPeople,
  viewedPerson,
} from "../../lib/dashboard/operator-view";

/** What `/api/user/learners/[id]` answers STAFF: the public-field select. */
type StaffProfileRead = Prisma.LearnerProfileGetPayload<{
  select: {
    id: true;
    userId: true;
    user: { select: typeof publicProfileUserSelect };
  };
}>;

const staffRead: StaffProfileRead = {
  id: "cp_learner",
  userId: "u_learner",
  user: {
    id: "u_learner",
    name: "Patrick Anderson",
    image: "https://img/patrick.png",
    profileDisplayImage: null,
    bio: null,
    city: null,
    country: null,
    linkedinUrl: null,
    timezone: "Asia/Kolkata",
    workExperiences: [],
    educations: [],
    certifications: [],
  },
};

const operator = {
  id: "u_operator",
  name: "Maria Brown",
  image: null,
  role: "STAFF",
  learnerProfileId: "cp_operator",
  expertProfileId: null,
} as unknown as User & UserProfileIds;
const learnerUser = {
  ...operator,
  id: "u_learner",
  name: "Patrick Anderson",
  role: "USER",
  learnerProfileId: "cp_learner",
} as unknown as User & UserProfileIds;
const learner = viewedPerson(staffRead);

describe("viewed learner", () => {
  it("reads the learner from the staff select and the owner/admin include alike", () => {
    expect(learner).toEqual({
      userId: "u_learner",
      name: "Patrick Anderson",
      image: "https://img/patrick.png",
    });
    const fullRead: Pick<TLearnerProfile, "userId"> & {
      user: Pick<TLearnerProfile["user"], "name" | "image">;
    } = {
      userId: "u_learner",
      user: { name: "Patrick Anderson", image: null },
    };
    expect(viewedPerson(fullRead)?.userId).toBe("u_learner");
    expect(viewedPerson(null)).toBeNull();
  });

  it("welcomes the owner back and names the learner for an operator", () => {
    expect(personalHomeTitle(learner, true)).toBe("Welcome back, Patrick");
    expect(personalHomeTitle(learner, false)).toBe("Patrick Anderson's home");
    expect(personalHomeTitle(null, false)).toBeNull();
  });

  it("keeps the operator in the avatar menu as Staff and the learner in the context bar", () => {
    const people = personalShellPeople({
      viewer: { name: "Maria Brown", image: null, role: "STAFF" },
      owner: { name: "Patrick Anderson", image: "https://img/patrick.png" },
      operatorView: true,
      sideLabel: "Learner",
    });
    expect(people.account).toEqual({
      name: "Maria Brown",
      image: null,
      roleLabel: "Staff",
    });
    expect(people.identity.name).toBe("Patrick Anderson");
    const own = personalShellPeople({
      viewer: { name: "Patrick Anderson", image: null, role: "LEARNER" },
      owner: { name: "Patrick Anderson", image: null },
      operatorView: false,
      sideLabel: "Learner",
    });
    expect(own.account.roleLabel).toBe("Learner");
  });
});

describe("HomePageClient in operator view", () => {
  it("hands Home the viewed learner, not the signed-in operator", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    qc.setQueryData(createLearnerQueries("cp_learner").eventsHome.queryKey, {
      consultations: [],
      mentorships: [],
    });
    render(
      <QueryClientProvider client={qc}>
        <UserProvider userDetails={operator} learner={learner}>
          <HomePageClient
            learnerId="cp_learner"
            viewerZone={{ zone: "Asia/Kolkata", own: true }}
          />
        </UserProvider>
      </QueryClientProvider>,
    );
    expect(mockHomeTab).toHaveBeenCalled();
    const props = mockHomeTab.mock.calls.at(-1)?.[0];
    expect(props?.learner).toEqual(learner);
    expect(props?.viewerOwnsProfile).toBe(false);
    expect(props).not.toHaveProperty("userDetails");
  });
});

describe("Learner settings for a non-owner", () => {
  function renderSettings(user: User & UserProfileIds) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UserProvider userDetails={user} learner={learner}>
          <LearnerSettingsLayout>
            <p>form</p>
          </LearnerSettingsLayout>
        </UserProvider>
      </QueryClientProvider>,
    );
  }

  it("drops the owner's 'Your …' subtitle for an operator", () => {
    renderSettings(operator);
    expect(
      screen.getByRole("heading", { name: "Learning profile" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Your /)).toBeNull();
  });

  it("keeps it for the learner", () => {
    renderSettings(learnerUser);
    expect(
      screen.getByText("Your goals, background and what you want to learn"),
    ).toBeInTheDocument();
  });

  it("lists no 'Your …' section descriptions on the hub for an operator", () => {
    mockPathname = "/dashboard/learner/cp_learner/settings";
    renderSettings(operator);
    expect(screen.getByText("Learning profile")).toBeInTheDocument();
    expect(screen.queryByText(/^Your /)).toBeNull();
    expect(screen.queryByRole("link", { name: /Account/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Notifications/ })).toBeNull();
    mockPathname = "/dashboard/learner/cp_learner/settings/profile";
  });
});

describe("ContextSwitcher in operator view", () => {
  it("marks the Staff facet current and says whose dashboard is open", async () => {
    mockPathname = "/dashboard/learner/cp_learner/home";
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ContextSwitcher viewing={{ ownerName: "Samantha Anderson" }} />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: /switch dashboard/ });
    expect(trigger).toHaveTextContent("Natalie Brown");
    expect(trigger).toHaveTextContent("Staff · viewing Samantha Anderson");
    fireEvent.keyDown(trigger, { key: "Enter" });
    const staff = await screen.findByRole("menuitem", { name: /Staff/ });
    expect(staff).toHaveAttribute("aria-current", "page");
    mockPathname = "/dashboard/learner/cp_learner/settings/profile";
  });

  it("holds a skeleton, never a stand-in name, until the owner's name loads", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ContextSwitcher viewing={{ ownerName: null }} />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: /switch dashboard/ });
    expect(trigger).not.toHaveTextContent(/viewing|this user/);
    expect(trigger.querySelector(".animate-pulse")).not.toBeNull();
  });

  it("titles the truncated lines with their full text", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ContextSwitcher viewing={{ ownerName: "Samantha Anderson" }} />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: /switch dashboard/ });
    expect(
      screen.getByTitle("Staff · viewing Samantha Anderson"),
    ).toBeVisible();
    expect(screen.getByTitle("Natalie Brown")).toBeVisible();
    // The avatar initial leads; the titles add nothing to the name.
    expect(trigger).toHaveAccessibleName(
      "N Natalie Brown Staff · viewing Samantha Anderson , switch dashboard",
    );
  });
});

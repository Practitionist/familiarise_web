/**
 * @jest-environment jsdom
 */

/**
 * The back-office shell: the avatar menu carries the operator's settings page
 * (the sidebar has no item for it), Approvals follows the layout's flag, and
 * on Home the badges come from the one detail request Home makes.
 */

import { existsSync } from "fs";
import { join } from "path";
import { cleanup, render } from "@testing-library/react";

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import type { DashboardShellProps } from "@/components/dashboard/DashboardShell";
import { accountSettingsLinks } from "@/components/dashboard/DashboardShellParts";
import { OperatorDashboardShell } from "@/components/dashboard/OperatorDashboardShell";
import {
  resolveBackofficeCapability,
  type BackofficeTree,
} from "@/lib/backoffice/capability";
import { flattenNav } from "@/lib/dashboard/nav/types";

const mockShell = jest.fn();
const mockCounts = jest.fn();
const mockPathname = { value: "/dashboard/admin/users" };

jest.mock("@/lib/auth-client", () => ({ useSession: jest.fn() }));
jest.mock("@/lib/auth/sign-out", () => ({ signOutEverywhere: jest.fn() }));
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname.value,
  useParams: () => ({ tree: mockPathname.value.split("/")[2] }),
}));
jest.mock("@/hooks/usePrefetchNavPaths", () => ({
  usePrefetchNavPaths: jest.fn(),
}));
jest.mock("@/components/dashboard/ContextSwitcher", () => ({
  ContextSwitcher: () => null,
}));
jest.mock("@/components/dashboard/DashboardShell", () => ({
  DashboardShell: (props: unknown) => {
    mockShell(props);
    return null;
  },
}));
jest.mock("@/components/dashboard/backoffice/useBackofficeNavCounts", () => ({
  useBackofficeNavCounts: (options: unknown) => {
    mockCounts(options);
    return { data: { counts: { support: 3 } } };
  },
}));

function shellProps(
  tree: BackofficeTree,
  props: { showApprovals?: boolean } = {},
): DashboardShellProps {
  render(
    <BackofficeCapabilityProvider
      value={resolveBackofficeCapability(
        tree === "admin" ? "ADMIN" : "STAFF",
        tree,
      )!}
      viewerId="op-1"
    >
      <OperatorDashboardShell userName="Asha" userImage={null} {...props}>
        <p>page</p>
      </OperatorDashboardShell>
    </BackofficeCapabilityProvider>,
  );
  return mockShell.mock.calls.at(-1)?.[0];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPathname.value = "/dashboard/admin/users";
});
afterEach(cleanup);

it.each(["admin", "staff"] as const)(
  "the %s avatar menu links to the operator's settings page, which exists",
  (tree) => {
    const { account, nav } = shellProps(tree);
    expect(account.settingsHref).toBe(`/dashboard/${tree}/settings`);
    expect(accountSettingsLinks(account)).toContainEqual({
      key: "personal",
      label: "Settings",
      href: `/dashboard/${tree}/settings`,
    });
    expect(
      existsSync(
        join(
          process.cwd(),
          "app/dashboard/(backoffice)/[tree]/settings/page.tsx",
        ),
      ),
    ).toBe(true);
    expect(flattenNav(nav).map((item) => item.path)).not.toContain("settings");
  },
);

it("lists Approvals only when the layout says it has a use", () => {
  const paths = (showApprovals: boolean) =>
    flattenNav(shellProps("admin", { showApprovals }).nav).map((i) => i.path);
  expect(paths(false)).not.toContain("money/approvals");
  expect(paths(true)).toContain("money/approvals");
});

it("feeds the badges from the counts body", () => {
  expect(shellProps("admin").badges).toEqual({ support: 3 });
});

it("asks for the detail body only on admin Home, so Home loads from one counts request", () => {
  shellProps("admin");
  expect(mockCounts).toHaveBeenLastCalledWith({ detail: false });
  mockPathname.value = "/dashboard/admin/home";
  shellProps("admin");
  expect(mockCounts).toHaveBeenLastCalledWith({ detail: true });
  mockPathname.value = "/dashboard/staff/support";
  shellProps("staff");
  expect(mockCounts).toHaveBeenLastCalledWith({ detail: false });
});

/**
 * @vitest-environment jsdom
 */

/**
 * The back-office shell: the avatar menu carries the operator's settings page
 * (the sidebar has no item for it), Approvals follows the layout's flag, and
 * on Home the badges come from the one detail request Home makes.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync } from "fs";
import { join } from "path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import type { DashboardShellProps } from "@/components/dashboard/DashboardShell";
import {
  AccountMenu,
  accountSettingsLinks,
} from "@/components/dashboard/DashboardShellParts";
import { OperatorDashboardShell } from "@/components/dashboard/OperatorDashboardShell";
import {
  resolveBackofficeCapability,
  type BackofficeTree,
} from "@/lib/backoffice/capability";
import { useSession } from "@/lib/auth-client";
import { buildFindIndex, filterFind } from "@/lib/dashboard/nav/find-index";
import { flattenNav } from "@/lib/dashboard/nav/types";

const mockShell = vi.hoisted(() => vi.fn());
const mockCounts = vi.hoisted(() => vi.fn());
const mockPathname = vi.hoisted(() => ({ value: "/dashboard/admin/users" }));

vi.mock("@/lib/auth-client", () => ({ useSession: vi.fn() }));
vi.mock("@/lib/auth/sign-out", () => ({ signOutEverywhere: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname.value,
  useParams: () => ({ tree: mockPathname.value.split("/")[2] }),
}));
vi.mock("@/hooks/usePrefetchNavPaths", () => ({
  usePrefetchNavPaths: vi.fn(),
}));
vi.mock("@/components/dashboard/ContextSwitcher", () => ({
  ContextSwitcher: () => null,
}));
vi.mock("@/components/dashboard/DashboardShell", () => ({
  DashboardShell: (props: unknown) => {
    mockShell(props);
    return null;
  },
}));
vi.mock("@/components/dashboard/backoffice/useBackofficeNavCounts", () => ({
  useBackofficeNavCounts: (options: unknown) => {
    mockCounts(options);
    return { data: { counts: { support: 3 } } };
  },
}));

function shellProps(tree: BackofficeTree): DashboardShellProps {
  render(
    <BackofficeCapabilityProvider
      value={resolveBackofficeCapability(
        tree === "admin" ? "ADMIN" : "STAFF",
        tree,
      )!}
      viewerId="op-1"
    >
      <OperatorDashboardShell userName="Asha" userImage={null}>
        <p>page</p>
      </OperatorDashboardShell>
    </BackofficeCapabilityProvider>,
  );
  return mockShell.mock.calls.at(-1)?.[0];
}

beforeEach(() => {
  vi.clearAllMocks();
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

it.each(["admin", "staff"] as const)(
  "the %s avatar menu renders a Settings link to the operator's page, and Find lists it",
  (tree) => {
    const { account, nav } = shellProps(tree);
    vi.mocked(useSession, { deep: true }).mockReturnValue({
      data: null,
    } as ReturnType<typeof useSession>);
    render(<AccountMenu account={account} onSignOut={vi.fn()} />);
    // Radix opens its trigger on Enter, the keyboard path the menu must support.
    fireEvent.keyDown(screen.getByRole("button", { name: "Account menu" }), {
      key: "Enter",
    });
    expect(screen.getByRole("menuitem", { name: "Settings" })).toHaveAttribute(
      "href",
      `/dashboard/${tree}/settings`,
    );

    const index = buildFindIndex({
      nav,
      account: accountSettingsLinks(account),
    });
    expect(filterFind(index, "settings")).toEqual([
      expect.objectContaining({
        href: `/dashboard/${tree}/settings`,
        group: "Account",
      }),
    ]);
  },
);

it("lists no Approvals, Earnings, Org payouts or Support spend item: they are tabs of Payouts or gone", () => {
  const paths = flattenNav(shellProps("admin").nav).map((i) => i.path);
  for (const gone of [
    "money/approvals",
    "money/earnings",
    "money/org-payouts",
    "money/support-spend",
  ]) {
    expect(paths).not.toContain(gone);
  }
  expect(paths).toContain("money/payouts");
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

it.each([
  "/dashboard/admin/users",
  "/dashboard/admin/money/payments",
  "/dashboard/admin/payments/26014b76-1d2a-4f3b-9c4d-5e6f7a8b9c0d",
])("puts no breadcrumb in the top bar on %s", (pathname) => {
  mockPathname.value = pathname;
  expect(shellProps("admin").contextBar.breadcrumbs).toBeUndefined();
});

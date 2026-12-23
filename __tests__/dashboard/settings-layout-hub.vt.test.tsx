import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

let mockPathname = vi.hoisted(() => "/s");
vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

import { SettingsLayout } from "../../components/dashboard/SettingsLayout";

const groups = [
  {
    title: "Account",
    sections: [{ key: "account", label: "Account", href: "/s/account" }],
  },
];

function renderAt(pathname: string) {
  mockPathname = pathname;
  render(
    <SettingsLayout title="Settings" groups={groups} basePath="/s">
      <p>page slot</p>
    </SettingsLayout>,
  );
}

it("shows only the hub on the hub, never the page slot or its loading fallback", () => {
  renderAt("/s");
  expect(
    screen.getByRole("navigation", { name: "Settings sections" }),
  ).toBeInTheDocument();
  expect(screen.queryByText("page slot")).toBeNull();
});

it("renders the section's page under its own header", () => {
  renderAt("/s/account");
  expect(screen.getByRole("heading", { name: "Account" })).toBeInTheDocument();
  expect(screen.getByText("page slot")).toBeInTheDocument();
});

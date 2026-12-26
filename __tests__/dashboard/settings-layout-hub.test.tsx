import { expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

let mockPathname = vi.hoisted(() => "/s");
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ push }),
}));

import {
  SettingsLayout,
  SettingsSaveBar,
} from "../../components/dashboard/SettingsLayout";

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

it("a wide hub shows each status and lists what needs doing", () => {
  cleanup();
  mockPathname = "/s";
  render(
    <SettingsLayout
      title="Settings"
      basePath="/s"
      wide
      groups={[
        {
          title: "Business",
          sections: [
            {
              key: "get-paid",
              label: "Get paid",
              href: "/s/get-paid",
              status: { label: "Bank account missing", tone: "warning" },
            },
          ],
        },
      ]}
      needs={[
        {
          sectionKey: "get-paid",
          title: "Add a bank account or UPI ID",
          section: "Get paid",
          action: "Add bank account",
          href: "/s/get-paid#account",
        },
      ]}
    >
      <p>page slot</p>
    </SettingsLayout>,
  );
  expect(
    screen.getByRole("heading", { name: /Needs you/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Add bank account" }),
  ).toHaveAttribute("href", "/s/get-paid#account");
  expect(screen.getByText("Bank account missing")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Get paid" })).toHaveAttribute(
    "href",
    "/s/get-paid",
  );
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
});

it("unsaved changes hold an in-app link until the person chooses", () => {
  cleanup();
  render(
    <>
      <a href="/elsewhere">Elsewhere</a>
      <SettingsSaveBar isSaving={false} isDirty onReset={() => {}} guardLeave />
    </>,
  );
  fireEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
  expect(screen.getByText("Leave without saving?")).toBeInTheDocument();
  expect(push).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Leave" }));
  expect(push).toHaveBeenCalledWith("/elsewhere");
});

it("opens the link held during a save once the work is saved", () => {
  cleanup();
  push.mockClear();
  const page = (isDirty: boolean) => (
    <>
      <a href="/elsewhere">Elsewhere</a>
      <SettingsSaveBar
        isSaving={isDirty}
        isDirty={isDirty}
        onReset={() => undefined}
        guardLeave
      />
    </>
  );
  const { rerender } = render(page(true));
  fireEvent.click(screen.getByText("Elsewhere"));
  expect(push).not.toHaveBeenCalled();
  rerender(page(false));
  expect(push).toHaveBeenCalledWith("/elsewhere");
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

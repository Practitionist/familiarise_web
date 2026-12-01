/**
 * The back-office list filter form: its controls show the filter the URL
 * applies, including after Clear navigates to the same page and the form stays
 * mounted, and it carries the values it is told to keep through Apply and Clear.
 */
import { render, screen } from "@testing-library/react";

import { ListFilterForm } from "@/components/dashboard/backoffice/ListFilterForm";

// jsdom has no ResizeObserver; the checkbox only measures itself with it.
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const form = (status: string | undefined, attention: boolean) => (
  <ListFilterForm
    action="/dashboard/staff/recordings"
    selects={[
      {
        name: "status",
        label: "Status",
        value: status,
        options: [{ value: "FAILED", label: "Failed" }],
      },
    ]}
    flags={[
      { name: "attention", label: "Needs attention", checked: attention },
    ]}
  />
);

it("shows the applied filter again when the URL's filter changes under a mounted form", () => {
  const { rerender } = render(form("FAILED", true));
  expect(screen.getByRole("combobox", { name: "Status" }).textContent).toBe(
    "Failed",
  );
  expect(
    screen
      .getByRole("checkbox", { name: "Needs attention" })
      .getAttribute("aria-checked"),
  ).toBe("true");

  // Clear: same path, no filters, the same form instance.
  rerender(form(undefined, false));
  expect(screen.getByRole("combobox", { name: "Status" }).textContent).toBe(
    "All",
  );
  expect(
    screen
      .getByRole("checkbox", { name: "Needs attention" })
      .getAttribute("aria-checked"),
  ).toBe("false");
});

it("submits the kept values with the filters and keeps them on Clear", () => {
  const { container } = render(
    <ListFilterForm
      action="/dashboard/staff/recordings"
      selects={[]}
      flags={[]}
      keep={{ purpose: "PRODUCT_ASSET", livePage: "3", settledPage: undefined }}
    />,
  );
  const hidden = [
    ...container.querySelectorAll<HTMLInputElement>('input[type="hidden"]'),
  ].map((i) => `${i.name}=${i.value}`);
  expect(hidden).toEqual(["purpose=PRODUCT_ASSET", "livePage=3"]);
  expect(screen.getByRole("link", { name: "Clear" }).getAttribute("href")).toBe(
    "/dashboard/staff/recordings?purpose=PRODUCT_ASSET&livePage=3",
  );
});

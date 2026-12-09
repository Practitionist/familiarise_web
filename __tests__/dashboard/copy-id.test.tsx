/**
 * CopyId shows a value in full and copies exactly that value; copying inside a
 * clickable row does not open the row.
 */
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";

const writeText = jest.fn();

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

it("shows the whole value and copies it, then says so", async () => {
  render(<CopyId value="pay_Abc123XYZ" label="Payment ID" />);
  expect(screen.getByText("pay_Abc123XYZ")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Copy Payment ID" }));
  expect(writeText).toHaveBeenCalledWith("pay_Abc123XYZ");
  expect(
    await screen.findByRole("button", { name: "Payment ID copied" }),
  ).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Payment ID copied");
});

it("does not trigger the row it sits in", async () => {
  const onRowClick = jest.fn();
  render(
    <div onClick={onRowClick} role="presentation">
      <CopyId value="order_1" />
    </div>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Copy ID" }));
  await screen.findByRole("button", { name: "ID copied" });
  expect(onRowClick).not.toHaveBeenCalled();
});

it("links out to the vendor page when given one, in a new tab", () => {
  render(
    <CopyId
      value="pay_1"
      href="https://vendor.example/payments/pay_1"
      hrefLabel="Open in vendor"
    />,
  );
  const link = screen.getByRole("link", { name: /Open in vendor/ });
  expect(link).toHaveAttribute("href", "https://vendor.example/payments/pay_1");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
});

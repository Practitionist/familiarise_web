/**
 * The typed word in the two confirm dialogs every money door uses: it is cleared when the
 * dialog closes or what it confirms changes, and the dialog hands back the word as typed.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ReasonDialog } from "@/components/dashboard/backoffice/money/ReasonDialog";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
});

const typeWord = (word: string) =>
  fireEvent.change(screen.getByLabelText(/to confirm/), {
    target: { value: word },
  });

describe("ConfirmDialog", () => {
  const dialog = (
    props: { open: boolean; confirmFor: string },
    onConfirm = vi.fn(),
  ) => (
    <ConfirmDialog
      open={props.open}
      title="Refund"
      confirmLabel="Refund"
      requireTyped="REFUND"
      confirmFor={props.confirmFor}
      onConfirm={onConfirm}
    />
  );

  it("clears the word when what it confirms changes, and when it is closed and opened again", () => {
    const { rerender } = render(
      dialog({ open: true, confirmFor: "pay_A|1500000" }),
    );
    typeWord("REFUND");
    rerender(dialog({ open: true, confirmFor: "pay_B|2000000" }));
    expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
    expect(screen.getByRole("button", { name: "Refund" })).toBeDisabled();

    typeWord("REFUND");
    rerender(dialog({ open: false, confirmFor: "pay_B|2000000" }));
    rerender(dialog({ open: true, confirmFor: "pay_B|2000000" }));
    expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
  });

  it("hands back the word as typed", () => {
    const onConfirm = vi.fn();
    render(dialog({ open: true, confirmFor: "pay_A|1500000" }, onConfirm));
    typeWord("REFUND");
    fireEvent.click(screen.getByRole("button", { name: "Refund" }));
    expect(onConfirm).toHaveBeenCalledWith({
      reason: undefined,
      typed: "REFUND",
    });
  });
});

describe("ReasonDialog", () => {
  const dialog = (open: boolean, onConfirm = vi.fn()) => (
    <ReasonDialog
      open={open}
      onOpenChange={vi.fn()}
      title="Cancel the whole series"
      description="Every seat is refunded."
      confirmLabel="Cancel series"
      pending={false}
      requireTyped="CANCEL"
      onConfirm={onConfirm}
    />
  );

  it("clears the word when closed, so the next door's dialog starts empty, and hands back the word as typed", () => {
    const onConfirm = vi.fn();
    const { rerender } = render(dialog(true, onConfirm));
    fireEvent.change(
      screen.getByLabelText("Reason (kept in the activity log)"),
      {
        target: { value: "The host left" },
      },
    );
    typeWord("CANCEL");
    fireEvent.click(screen.getByRole("button", { name: "Cancel series" }));
    expect(onConfirm).toHaveBeenCalledWith("The host left", "CANCEL");

    rerender(dialog(false, onConfirm));
    rerender(dialog(true, onConfirm));
    expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
  });
});
